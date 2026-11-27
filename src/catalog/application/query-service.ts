import {
  freezeAuthorization,
  pageSchema,
  querySchema,
  enrichmentRequestSchema,
  type AuthorizedCatalogContext,
  type TrustedScope,
} from "../domain/model.ts";
import type { CatalogRepository, DeliveryProvider } from "./ports.ts";
import { Publication } from "../../execution/domain/publication.ts";
import { EventChannel } from "../../execution/application/event-channel.ts";
import { Session, type CleanupReport } from "../../execution/application/session.ts";
import {
  OperationError,
  policy,
  type Budgets,
  type Clock,
  type Metrics,
} from "../../execution/application/ports.ts";
import {
  completeSchema,
  enrichmentSchema,
  initialSchema,
  patchSchema,
  summarize,
  validateBatch,
  type Batch,
  type Cell,
  type Complete,
  type Failure,
  type QueryEvent,
} from "../../protocol/catalog.ts";
import type { z } from "zod";

export interface Outcome {
  readonly status: "full" | "partial" | "failed" | "cancelled" | "preinitial_failed";
  readonly initialAccepted: boolean;
}
interface OwnedHandle {
  readonly finished: Promise<Outcome>;
  readonly cleanupDone: Promise<CleanupReport>;
  cancel(): void;
  transportClosed(): void;
}
export interface QueryHandle extends OwnedHandle {
  readonly events: EventChannel<QueryEvent>;
}
export interface EnrichmentHandle extends OwnedHandle {
  readonly result: Promise<z.infer<typeof enrichmentSchema>>;
}
export interface RequestIdentity {
  readonly requestId: string;
  readonly scope: TrustedScope;
  readonly signal: AbortSignal;
}

function failure(error: unknown): Failure {
  if (error instanceof OperationError && error.code === "OVERLOADED") {
    return { status: "skipped", reason: "overloaded" };
  }
  const code = error instanceof Error ? error.message : "";
  switch (code) {
    case "GROUP_TIMEOUT":
    case "DEADLINE_EXCEEDED":
    case "UPSTREAM_TIMEOUT":
    case "UPSTREAM_ERROR":
    case "INVALID_RESULT":
    case "RESPONSE_LIMIT":
    case "SERVER_SHUTDOWN":
      return { status: "error", code };
    default:
      return { status: "error", code: "INVALID_RESULT" };
  }
}

function completionReason(result: Failure): Complete["reason"] {
  if (result.status === "skipped") {
    return "finished";
  }
  if (result.code === "GROUP_TIMEOUT" || result.code === "DEADLINE_EXCEEDED") {
    return "deadline";
  }
  if (result.code === "RESPONSE_LIMIT") {
    return "resource_limit";
  }
  if (result.code === "SERVER_SHUTDOWN") {
    return "server_shutdown";
  }
  return "finished";
}

const byteLength = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

/** Catalog use cases compose execution services through explicit ports. */
export class CatalogQueryService {
  #catalog: CatalogRepository;
  #delivery: DeliveryProvider;
  #budgets: Budgets;
  #clock: Clock;
  #metrics: Metrics;
  constructor(
    catalog: CatalogRepository,
    delivery: DeliveryProvider,
    budgets: Budgets,
    clock: Clock,
    metrics: Metrics,
  ) {
    this.#catalog = catalog;
    this.#delivery = delivery;
    this.#budgets = budgets;
    this.#clock = clock;
    this.#metrics = metrics;
  }

  start(
    readRequest: (signal: AbortSignal) => Promise<unknown>,
    identity: RequestIdentity,
  ): QueryHandle {
    const session = new Session(this.#budgets, this.#clock, this.#metrics, identity.signal);
    const channel = new EventChannel<QueryEvent>(() => session.cancel());
    const publication = new Publication();
    const meta = () => ({
      protocolVersion: 1 as const,
      requestId: identity.requestId,
      seq: publication.nextSeq,
    });
    const main = async (): Promise<Outcome> => {
      let cells: Cell[] = [];
      let requested = false;
      const finish = (resolution?: Failure, defect = false): Outcome => {
        const pendingResolution =
          publication.pending && resolution
            ? [{ group: "delivery" as const, result: resolution }]
            : [];
        if (pendingResolution.length && resolution) {
          cells = publication.ids.map(() => resolution);
        }
        const summary = summarize(publication.ids.length, requested, cells);
        const status = defect ? "failed" : summary.error + summary.skipped > 0 ? "partial" : "full";
        const complete = completeSchema.parse({
          ...meta(),
          type: "complete",
          status,
          reason: defect
            ? "internal_error"
            : resolution
              ? completionReason(resolution)
              : "finished",
          pendingResolution,
          summary,
          elapsedMs: Math.max(0, this.#clock.now() - session.startedAt),
        });
        channel.publish(complete, true);
        publication.finish();
        channel.close();
        return { status, initialAccepted: true };
      };
      try {
        const prepared = await session.prepare(async (signal, deadline) => {
          const parsed = querySchema.safeParse(await readRequest(signal));
          if (!parsed.success) {
            throw new OperationError("INVALID_REQUEST", 400);
          }
          const wants = parsed.data.defer?.includes("delivery") ?? false;
          const raw = await this.#catalog.authorize(
            parsed.data.input,
            wants,
            identity.scope,
            session.context(null, signal, deadline),
          );
          let authorized: AuthorizedCatalogContext;
          try {
            authorized = freezeAuthorization(raw, parsed.data.input.deliveryContextId, wants);
          } catch {
            throw new OperationError("INVALID_AUTHORIZATION_RESULT", 500);
          }
          if (byteLength(authorized) > 4096) {
            throw new OperationError("INVALID_AUTHORIZATION_RESULT", 500);
          }
          return { wants, authorized, pageSize: parsed.data.input.pageSize ?? 18 };
        });
        session.admit();
        const rootDeadline = Math.min(
          session.startedAt + policy.requiredMs,
          this.#clock.now() + policy.rootMs,
          session.totalDeadline,
        );
        const page = await session.task(rootDeadline, "ROOT_TIMEOUT", async (signal) => {
          const raw = await this.#catalog.list(
            identity.scope,
            session.context(prepared.authorized, signal, rootDeadline),
          );
          const parsed = pageSchema.safeParse(raw);
          if (
            !parsed.success ||
            parsed.data.items.length > prepared.pageSize ||
            parsed.data.items.some((item) => byteLength(item) > 1024)
          ) {
            throw new OperationError("INVALID_ROOT_RESULT", 500);
          }
          return parsed.data;
        });
        requested = prepared.wants && page.items.length > 0;
        const initial = initialSchema.parse({
          ...meta(),
          type: "initial",
          query: "products.list.v1",
          page,
          pendingGroups: requested ? ["delivery"] : [],
        });
        try {
          channel.publish(initial, false, () => session.assertBefore(rootDeadline, "ROOT_TIMEOUT"));
        } catch (error) {
          if (error instanceof OperationError && error.code === "RESPONSE_LIMIT") {
            throw new OperationError("INVALID_ROOT_RESULT", 500);
          }
          throw error;
        }
        publication.initial(
          page.items.map((item) => item.id),
          requested,
        );
        if (!requested) {
          return finish();
        }
        // Reserve a worst-case group event plus terminal capacity before starting I/O.
        if (channel.bufferedBytes + 65_536 + 8192 > 131_072) {
          return finish({ status: "skipped", reason: "overloaded" });
        }
        let batch: Batch;
        const groupDeadline = Math.min(this.#clock.now() + policy.groupMs, session.totalDeadline);
        try {
          batch = await this.loadGroup(
            session,
            publication.ids,
            prepared.authorized,
            groupDeadline,
          );
        } catch (error) {
          if (
            session.signal.aborted &&
            session.signal.reason instanceof OperationError &&
            session.signal.reason.code === "CANCELLED"
          ) {
            throw session.signal.reason;
          }
          return finish(failure(error));
        }
        const patch = patchSchema.parse({
          ...meta(),
          type: "patch",
          group: "delivery",
          items: batch,
        });
        try {
          channel.publish(patch, false, () => session.assertBefore(groupDeadline, "GROUP_TIMEOUT"));
        } catch (error) {
          return finish(failure(error));
        }
        publication.patch(batch.map((item) => item.id));
        cells = batch.map((item) => item.result);
        return finish();
      } catch (error) {
        if (
          session.signal.aborted &&
          session.signal.reason instanceof OperationError &&
          session.signal.reason.code === "CANCELLED"
        ) {
          channel.close();
          return { status: "cancelled", initialAccepted: publication.nextSeq > 0 };
        }
        if (publication.nextSeq > 0 && !publication.complete) {
          try {
            return finish({ status: "error", code: "INTERNAL_ERROR" }, true);
          } catch {
            channel.close(error);
          }
        } else {
          channel.close(error);
        }
        return { status: "preinitial_failed", initialAccepted: false };
      }
    };
    const finished = main();
    return {
      events: channel,
      finished,
      cleanupDone: finished.then(() => session.cleanup()),
      cancel: () => session.cancel(),
      transportClosed: () => session.transportClosed(),
    };
  }

  enrich(
    readRequest: (signal: AbortSignal) => Promise<unknown>,
    identity: RequestIdentity,
  ): EnrichmentHandle {
    const session = new Session(this.#budgets, this.#clock, this.#metrics, identity.signal);
    const result = (async () => {
      const prepared = await session.prepare(async (signal, deadline) => {
        const parsed = enrichmentRequestSchema.safeParse(await readRequest(signal));
        if (!parsed.success) {
          throw new OperationError("INVALID_REQUEST", 400);
        }
        const input = {
          categoryId: "chairs" as const,
          sort: "newest" as const,
          deliveryContextId: parsed.data.deliveryContextId,
        };
        const raw = await this.#catalog.authorize(
          input,
          true,
          identity.scope,
          session.context(null, signal, deadline),
          parsed.data.ids,
        );
        let authorized: AuthorizedCatalogContext;
        try {
          authorized = freezeAuthorization(raw, input.deliveryContextId, true);
        } catch {
          throw new OperationError("INVALID_AUTHORIZATION_RESULT", 500);
        }
        if (byteLength(authorized) > 4096) {
          throw new OperationError("INVALID_AUTHORIZATION_RESULT", 500);
        }
        return { ids: parsed.data.ids, authorized };
      });
      session.admit();
      let items: Batch;
      const groupDeadline = Math.min(this.#clock.now() + policy.groupMs, session.totalDeadline);
      try {
        items = await this.loadGroup(session, prepared.ids, prepared.authorized, groupDeadline);
        session.assertBefore(groupDeadline, "GROUP_TIMEOUT");
      } catch (error) {
        if (
          session.signal.aborted &&
          session.signal.reason instanceof OperationError &&
          session.signal.reason.code === "CANCELLED"
        ) {
          throw session.signal.reason;
        }
        const result = failure(error);
        items = prepared.ids.map((id) => ({ id, result }));
      }
      return enrichmentSchema.parse({
        requestId: identity.requestId,
        group: "delivery",
        items,
        status: items.some(
          (item) => item.result.status === "error" || item.result.status === "skipped",
        )
          ? "partial"
          : "full",
      });
    })();
    const finished: Promise<Outcome> = result.then(
      (value) => ({ status: value.status, initialAccepted: false }),
      () => ({
        status: session.signal.aborted ? "cancelled" : "preinitial_failed",
        initialAccepted: false,
      }),
    );
    return {
      result,
      finished,
      cleanupDone: finished.then(() => session.cleanup()),
      cancel: () => session.cancel(),
      transportClosed: () => session.transportClosed(),
    };
  }

  private async loadGroup(
    session: Session,
    ids: readonly string[],
    authorized: AuthorizedCatalogContext,
    deadline: number,
  ): Promise<Batch> {
    return session.task(deadline, "GROUP_TIMEOUT", async (signal) => {
      const raw = await this.#delivery.batch(ids, session.context(authorized, signal, deadline));
      let batch: Batch;
      try {
        batch = validateBatch(raw, ids);
      } catch {
        throw new OperationError("INVALID_RESULT", 502);
      }
      if (
        batch.some((item) => item.result.status === "ready" && byteLength(item.result.value) > 768)
      ) {
        throw new OperationError("INVALID_RESULT", 502);
      }
      return batch;
    });
  }
}
