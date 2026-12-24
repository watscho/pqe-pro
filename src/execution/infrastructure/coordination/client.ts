import { Agent } from "node:https";
import { uuidV7 } from "../../../shared/infrastructure/uuid-v7.ts";
import * as z from "zod";
import type { Clock, Lease } from "../../application/ports.ts";
import type {
  CallContext,
  OperationAuthority,
  OperationReceipt,
  SourceSettlement,
} from "../../application/generic-contracts.ts";
import { AdmissionError, FairAdmission } from "../../application/admission.ts";
import {
  AuthorityError,
  type AuthorityCommandDiagnostic,
} from "../../application/authority-error.ts";
import {
  IntentTimings,
  type IntentTimingOutcome,
  type IntentTimingSnapshot,
} from "./intent-timing.ts";
import { isOwnershipBookkeeping } from "../../application/control-admission.ts";
import { SourceFailure } from "../../application/source-failure.ts";
import {
  runtimeBootSchema,
  workerGrantSchema,
  operationReceiptSchema,
  settlementSchema,
  type WorkerGrant,
  type ControlCommand,
} from "../../domain/control-contracts.ts";
import { boundedHttps, isHttpsNotDispatchedFailure } from "../http/bounded-https.ts";
import { HttpsMilestones } from "../http/https-milestones.ts";
import { controlTaskBudgetHeader, encodeControlTaskBudget } from "../http/control-budget.ts";
import {
  matchesPreboundHttpIntent,
  preboundHttpIntent,
  type PreboundHttpIntent,
} from "../http/operation-identity.ts";
import { commandHash } from "./command-hash.ts";
import {
  MetadataRedispatch,
  type MetadataDispatchSnapshot,
  type MetadataRedispatchPolicy,
} from "./metadata-redispatch.ts";
import {
  confirmedControlReply,
  controlOutcomeObservationMs,
  ownControlResponse,
  type ConfirmedControlReply,
  type OwnedControlResponse,
} from "./control-response.ts";
const ownershipBookkeepingMs = 500;

function notDispatchedReply(
  error: unknown,
):
  | { readonly state: "not_dispatched"; readonly code: "OVERLOADED" | "CONTROL_UNAVAILABLE" }
  | undefined {
  if (!isHttpsNotDispatchedFailure(error)) {
    return undefined;
  }

  return {
    state: "not_dispatched",
    code:
      error instanceof SourceFailure && error.code === "UPSTREAM_TIMEOUT"
        ? "OVERLOADED"
        : "CONTROL_UNAVAILABLE",
  };
}

function commandFailureOutcome(
  error: unknown,
): Exclude<AuthorityCommandDiagnostic["rpcOutcome"], "uncertain_reply"> {
  try {
    if (
      error instanceof Error &&
      Object.getOwnPropertyDescriptor(error, "message")?.value === "CONTROL_REPLY_ID_MISMATCH"
    ) {
      return "mismatched_reply";
    }

    if (error instanceof SourceFailure) {
      if (error.code === "UPSTREAM_TIMEOUT") {
        return "timeout";
      }

      if (error.category === "transport") {
        return "transport";
      }

      if (error.category === "server") {
        return "server";
      }

      if (error.category === "rejected") {
        return "rejected";
      }

      return "malformed";
    }

    if (error instanceof z.ZodError) {
      return "malformed";
    }
  } catch {
    // Diagnostic classification cannot change command ownership or the original failure.
  }

  return "unknown";
}

function commandElapsedMs(clock: Clock, started: number | undefined): number {
  if (started === undefined) {
    return 0;
  }

  try {
    const elapsed = clock.now() - started;
    if (Number.isFinite(elapsed)) {
      return Math.min(86400000, Math.max(0, elapsed));
    }
  } catch {
    // Failed diagnostic clocks cannot replace the command's original failure.
  }

  return 0;
}

export interface AuthorityClientOptions {
  readonly endpoint: string;
  readonly ca: string;
  readonly servername?: string;
  readonly credential: string;
  readonly binding: z.infer<typeof runtimeBootSchema>;
  readonly clock: Clock;
  readonly registeredBorrow?: boolean;
  readonly metadataRedispatch?: MetadataRedispatchPolicy;
}
interface OwnedOperation {
  readonly receipt: OperationReceipt;
  readonly httpIntent?: PreboundHttpIntent;
}
/** Only metadata outcome lookup may follow a lost acknowledgement. No business operation is repeated. */
export class AuthorityClient implements OperationAuthority {
  readonly beginRegistered?: NonNullable<OperationAuthority["beginRegistered"]>;
  #options: AuthorityClientOptions;
  #agent: Agent;
  readonly #intentTimings: IntentTimings;
  readonly #metadataRedispatch: MetadataRedispatch;
  #gate: FairAdmission;
  #ready = false;
  #uncertain = 0;
  #contexts = new Map<string, OwnedOperation>();
  #beginning = new Set<string>();
  #allocatedServers: readonly string[] = [];
  #grant: WorkerGrant | undefined;
  constructor(options: AuthorityClientOptions) {
    this.#intentTimings = new IntentTimings(options.clock);
    this.#metadataRedispatch = new MetadataRedispatch(options.metadataRedispatch);
    const endpoint = new URL(options.endpoint);
    if (
      endpoint.protocol !== "https:" ||
      endpoint.username ||
      endpoint.password ||
      endpoint.hash ||
      endpoint.search
    ) {
      throw new Error("INVALID_AUTHORITY_ENDPOINT");
    }
    z.string()
      .regex(/^[a-f0-9]{64}$/u)
      .parse(options.credential);
    runtimeBootSchema.parse(options.binding);
    this.#options = Object.freeze({ ...options, binding: Object.freeze({ ...options.binding }) });
    this.#agent = new Agent({
      keepAlive: true,
      maxSockets: 2,
      maxFreeSockets: 2,
      maxTotalSockets: 2,
    });
    this.#gate = new FairAdmission(2, 32, 1, options.clock, "root_priority");

    if (options.registeredBorrow === true) {
      this.beginRegistered = this.#beginRegistered.bind(this);
    }
  }
  intentTimings(): IntentTimingSnapshot {
    return this.#intentTimings.snapshot();
  }

  metadataDispatches(): MetadataDispatchSnapshot {
    return this.#metadataRedispatch.snapshot();
  }

  healthy(): boolean {
    return this.#ready && this.#uncertain === 0;
  }
  get grant(): WorkerGrant {
    if (!this.#grant) {
      throw new Error("WORKER_NOT_ADMITTED");
    }
    return this.#grant;
  }
  async verify(): Promise<WorkerGrant> {
    if (this.#uncertain) {
      throw new Error("AUTHORITY_RECONCILIATION_REQUIRED");
    }
    const body = this.#options.binding;
    const result = await this.#command(
      { kind: "boot", commandId: uuidV7(), body },
      this.#options.clock.now() + 500,
    );
    this.#grant = workerGrantSchema.parse(result);
    if (
      this.#grant.generation !== body.generation ||
      this.#grant.runtimeId !== body.runtimeId ||
      this.#grant.containerId !== body.containerId ||
      this.#grant.artifactHash !== body.artifactHash ||
      this.#grant.bootId !== body.bootId ||
      new Set(this.#grant.allocations.map((value) => value.serverId)).size !==
        this.#grant.allocations.length
    ) {
      throw new Error("WORKER_GRANT_MISMATCH");
    }
    this.#allocatedServers = Object.freeze(
      this.#grant.allocations.map((allocation) => allocation.serverId),
    );
    this.#ready = true;
    return this.#grant;
  }
  async begin(
    context: CallContext,
    sourceId: string,
    intent?: Readonly<Record<string, string | number>>,
  ): Promise<OperationReceipt> {
    const generation = this.#options.binding.generation;
    const operationId = context.operationId;
    this.#claimOperation(operationId);

    try {
      let httpIntent: PreboundHttpIntent | undefined;

      try {
        httpIntent = preboundHttpIntent(intent, generation, operationId, this.#allocatedServers);
      } catch (error) {
        throw new AuthorityError("not_started", "CONTROL_REJECTED", { cause: error });
      }

      const body = {
        generation,
        operationId,
        sourceId,
        ...(intent ? { intent: httpIntent ?? intent } : {}),
      };
      const value = await this.#command(
        { kind: "begin", commandId: uuidV7(), body },
        context.deadlineAtMs,
        context,
      );

      return this.#rememberReceipt(value, body, httpIntent);
    } finally {
      this.#beginning.delete(operationId);
    }
  }
  async acquired(
    receipt: OperationReceipt,
    identity: Readonly<Record<string, string | number>>,
  ): Promise<void> {
    const owned = this.#contexts.get(receipt.operationId);
    if (!owned) {
      throw new AuthorityError("not_started", "CONTROL_REJECTED");
    }

    if (
      receipt.generation !== owned.receipt.generation ||
      receipt.sourceId !== owned.receipt.sourceId
    ) {
      this.#rejectBinding(new Error("OPERATION_RECEIPT_SCOPE_MISMATCH"));
    }

    if (owned.httpIntent) {
      try {
        if (!matchesPreboundHttpIntent(owned.httpIntent, identity)) {
          throw new Error("HTTP_ACQUISITION_SCOPE_MISMATCH");
        }
      } catch (error) {
        this.#rejectBinding(error);
      }

      // Begin already committed this locator. Its acquiring phase stays charged until settlement.
      return;
    }

    await this.#command(
      { kind: "acquired", commandId: uuidV7(), body: { receipt, identity } },
      // This receipt already owns a physical acquisition; identity survives logical expiry.
      this.#options.clock.now() + ownershipBookkeepingMs,
    );
  }
  async #beginRegistered(
    context: CallContext,
    sourceId: string,
    identity: Readonly<Record<string, string | number>>,
  ): Promise<OperationReceipt> {
    const operationId = context.operationId;
    this.#claimOperation(operationId);

    try {
      const body = {
        generation: this.#options.binding.generation,
        operationId,
        sourceId,
        identity,
      };
      const value = await this.#command(
        { kind: "begin_registered", commandId: uuidV7(), body },
        context.deadlineAtMs,
        context,
      );

      return this.#rememberReceipt(value, body);
    } finally {
      this.#beginning.delete(operationId);
    }
  }

  #claimOperation(operationId: string): void {
    if (
      !this.healthy() ||
      this.#contexts.size + this.#beginning.size >= 32 ||
      this.#contexts.has(operationId) ||
      this.#beginning.has(operationId)
    ) {
      throw new AuthorityError("not_started", "CONTROL_UNAVAILABLE");
    }

    this.#beginning.add(operationId);
  }

  #rememberReceipt(
    value: unknown,
    expected: OperationReceipt,
    httpIntent?: PreboundHttpIntent,
  ): OperationReceipt {
    let receipt: OperationReceipt;

    try {
      receipt = Object.freeze(operationReceiptSchema.parse(value));
      if (
        receipt.generation !== expected.generation ||
        receipt.operationId !== expected.operationId ||
        receipt.sourceId !== expected.sourceId ||
        this.#contexts.has(receipt.operationId)
      ) {
        throw new Error("OPERATION_RECEIPT_SCOPE_MISMATCH");
      }
    } catch (error) {
      this.#rejectBinding(error);
    }

    this.#contexts.set(
      receipt.operationId,
      Object.freeze({ receipt, ...(httpIntent ? { httpIntent } : {}) }),
    );
    return receipt;
  }

  #rejectBinding(cause: unknown): never {
    this.#uncertain++;
    this.#ready = false;
    throw new AuthorityError("uncertain", "CONTROL_UNAVAILABLE", { cause });
  }
  async settle(receipt: OperationReceipt, settlement: SourceSettlement): Promise<void> {
    await this.#command(
      {
        kind: "settle",
        commandId: uuidV7(),
        body: {
          receipt,
          report: settlementSchema.parse({
            state: settlement.state,
            unknownRemoteOutcomes: settlement.unknownRemoteOutcomes,
            ...(settlement.resourceIdentity !== undefined
              ? { resourceIdentity: settlement.resourceIdentity }
              : {}),
          }),
        },
      },
      this.#options.clock.now() + ownershipBookkeepingMs,
    );
    this.#contexts.delete(receipt.operationId);
  }
  async #command(
    rawCommand: ControlCommand,
    deadline: number,
    correlation?: CallContext,
  ): Promise<unknown> {
    const { clock, endpoint, ca, credential, binding } = this.#options;
    let command: ControlCommand;

    try {
      command = this.#metadataRedispatch.own(rawCommand);
    } catch (cause) {
      throw new AuthorityError("not_started", "CONTROL_REJECTED", { cause });
    }

    const timing =
      correlation && (command.kind === "begin" || command.kind === "begin_registered")
        ? this.#intentTimings.start(command.kind, correlation)
        : undefined;
    let timingOutcome: IntentTimingOutcome = "failed";
    let lease: Lease;
    try {
      lease = await this.#gate.acquire({
        tenant: "control",
        root: isOwnershipBookkeeping(command),
        deadline,
        signal: new AbortController().signal,
      });
    } catch (error) {
      timing?.finish("not_started");
      // Admission failed before any RPC existed; no remote mutation or outcome lookup is possible.
      const code =
        error instanceof AdmissionError && error.code !== "DRAINING"
          ? "OVERLOADED"
          : "CONTROL_UNAVAILABLE";
      throw new AuthorityError("not_started", code, { cause: error });
    }
    timing?.admitted();
    const call = (
      path: "/v1/control" | "/v1/lookup",
      input: unknown,
      callDeadline = deadline,
      observation?: {
        readonly signal: AbortSignal;
        readonly responseDeadline: number;
        readonly milestones?: HttpsMilestones;
      },
    ) => {
      this.#metadataRedispatch.attempt(path === "/v1/control" ? "control" : "lookup");

      return boundedHttps({
        url: new URL(path, endpoint),
        ca,
        ...(this.#options.servername ? { servername: this.#options.servername } : {}),
        token: credential,
        method: "POST",
        input,
        maxBytes: 16384,
        signal: observation?.signal ?? new AbortController().signal,
        deadline: observation?.responseDeadline ?? callDeadline,
        ...(observation ? { dispatchDeadline: callDeadline } : {}),
        clock,
        agent: this.#agent,
        ...(observation?.milestones ? { milestones: observation.milestones } : {}),
        headers: {
          "x-pqe-command-id": command.commandId,
        },
        headersAtDispatch: () => ({
          [controlTaskBudgetHeader]: encodeControlTaskBudget(callDeadline, clock.now()),
        }),
      });
    };
    let rpcStarted: number | undefined;
    let rpcOutcome: AuthorityCommandDiagnostic["rpcOutcome"] | undefined;
    let responseOwner: OwnedControlResponse | undefined;
    let milestones: HttpsMilestones | undefined;
    let lookupCompletion: Promise<unknown> | undefined;
    let lookupController: AbortController | undefined;

    try {
      rpcStarted = clock.now();

      if (rpcStarted >= deadline) {
        throw new AuthorityError("not_started", "OVERLOADED");
      }
      timing?.rpcStarted(rpcStarted);
      const rpcOrigin = rpcStarted;
      const dispatch = async (): Promise<ConfirmedControlReply> => {
        // The latest attempt has its own milestones, relative to the original RPC origin.
        milestones = timing ? new HttpsMilestones(clock, rpcOrigin) : undefined;
        let reply: unknown;

        if (command.kind === "begin" || command.kind === "begin_registered") {
          responseOwner = ownControlResponse({
            clock,
            deadline,
            ...(milestones ? { milestones } : {}),
            request: (signal, dispatchDeadline, responseDeadline) =>
              call("/v1/control", command, dispatchDeadline, {
                signal,
                responseDeadline,
                ...(milestones ? { milestones } : {}),
              }),
          });
          reply = await responseOwner.logical;
        } else {
          // boundedHttps settles only after its request and response streams have closed.
          reply = await call("/v1/control", command);
        }

        return confirmedControlReply(reply, command.commandId);
      };
      const redispatchOpen = () =>
        !this.#gate.draining &&
        (correlation === undefined || (!correlation.signal.aborted && this.healthy())) &&
        clock.now() < deadline;
      let result = await dispatch();

      if (this.#metadataRedispatch.permits(command, result) && redispatchOpen()) {
        await responseOwner?.close();
        responseOwner = undefined;

        // Ownership and the original absolute budget survive the serial handoff.
        if (redispatchOpen()) {
          this.#metadataRedispatch.redispatch();
          result = await dispatch();
        }
      }

      timing?.rpcStopped();

      if (result.state === "committed") {
        timingOutcome = "success";
        return result.value;
      }

      if (result.code !== "OVERLOADED") {
        this.#ready = false;
      }

      throw new AuthorityError("not_started", result.code);
    } catch (error) {
      milestones?.mark("rpcCatchEntryMs");
      timing?.rpcStopped();
      const unsent = notDispatchedReply(error);

      if (unsent) {
        timingOutcome = "not_started";

        if (unsent.code !== "OVERLOADED") {
          this.#ready = false;
        }

        throw new AuthorityError("not_started", unsent.code, { cause: error });
      }

      if (error instanceof AuthorityError && error.disposition === "not_started") {
        timingOutcome = "not_started";
        throw error;
      }

      if (error instanceof AuthorityError && error.disposition === "uncertain") {
        rpcOutcome ??= "uncertain_reply";
      } else {
        rpcOutcome ??= commandFailureOutcome(error);
      }

      milestones?.mark("failureObservedMs");
      const rpcElapsedMs = commandElapsedMs(clock, rpcStarted);
      let lookupStarted: number | undefined;
      let lookupOutcome: AuthorityCommandDiagnostic["lookupOutcome"] | undefined;
      let lookupElapsedMs = 0;

      try {
        const lookupSchema = z.strictObject({
          commandId: z.uuid(),
          found: z.boolean(),
          value: z.unknown(),
        });
        const body = {
          generation: binding.generation,
          commandId: command.commandId,
          hash: commandHash(command.kind, command.body),
          requiresActive: command.kind !== "settle",
        };
        lookupStarted = clock.now();
        timing?.lookupStarted(lookupStarted);
        let lookupDeadline = lookupStarted + controlOutcomeObservationMs;

        if (responseOwner) {
          lookupDeadline = Math.min(lookupDeadline, responseOwner.observationDeadline);
        }

        lookupController = new AbortController();
        const lookupSignal = lookupController.signal;
        const lookup = (async (): Promise<ConfirmedControlReply> => {
          try {
            const result = lookupSchema.parse(
              await call("/v1/lookup", body, lookupDeadline, {
                signal: lookupSignal,
                responseDeadline: lookupDeadline,
              }),
            );

            if (result.commandId === command.commandId && result.found) {
              return { state: "committed", value: result.value };
            }

            lookupOutcome = result.commandId === command.commandId ? "missing" : "mismatched_reply";
            throw new Error("CONTROL_OUTCOME_UNCONFIRMED");
          } catch (lookupError) {
            lookupOutcome ??= commandFailureOutcome(lookupError);
            throw lookupError;
          } finally {
            lookupElapsedMs = commandElapsedMs(clock, lookupStarted);
            timing?.lookupStopped();
          }
        })();
        lookupCompletion = lookup;
        let result: ConfirmedControlReply | NonNullable<ReturnType<typeof notDispatchedReply>>;

        if (responseOwner) {
          // A missing lookup cannot disprove a command whose original response is still owned.
          result = await Promise.any([
            responseOwner.completion.then(
              (value) => confirmedControlReply(value, command.commandId),
              (failure: unknown) => {
                const proof = notDispatchedReply(failure);

                if (!proof) {
                  throw failure;
                }

                return proof;
              },
            ),
            lookup,
          ]);
        } else {
          result = await lookup;
        }

        // Local non-dispatch proof grants nothing and does not accept a late remote reply.
        if (result.state === "not_dispatched") {
          timingOutcome = "not_started";

          if (result.code !== "OVERLOADED") {
            this.#ready = false;
          }

          throw new AuthorityError("not_started", result.code);
        }

        // Timers may run late; acceptance still uses the shared absolute cutoff.
        if (clock.now() >= lookupDeadline) {
          throw new SourceFailure("transport", "UPSTREAM_TIMEOUT");
        }

        if (result.state === "not_started") {
          timingOutcome = "not_started";

          if (result.code !== "OVERLOADED") {
            this.#ready = false;
          }

          throw new AuthorityError("not_started", result.code);
        }

        timingOutcome = "recovered";
        return result.value;
      } catch (lookupError) {
        if (lookupError instanceof AuthorityError && lookupError.disposition === "not_started") {
          throw lookupError;
        }

        lookupOutcome ??= commandFailureOutcome(lookupError);
        /* Unconfirmed metadata remains charged; no business dispatch/retry follows. */
      }

      timingOutcome = "uncertain";
      this.#uncertain++;
      this.#ready = false;
      throw new AuthorityError("uncertain", "CONTROL_UNAVAILABLE", {
        diagnostic: {
          rpcOutcome,
          rpcElapsedMs,
          lookupOutcome,
          lookupElapsedMs,
        },
      });
    } finally {
      try {
        // Aborting local lookup I/O does not prove remote SQL settlement.
        lookupController?.abort();
        await responseOwner?.close();

        if (lookupCompletion) {
          await lookupCompletion.catch(() => undefined);
        }
      } finally {
        lease.release();
        timing?.finish(timingOutcome, milestones?.snapshot());
      }
    }
  }
  close(): void {
    if (this.#contexts.size || this.#beginning.size || this.#uncertain) {
      throw new Error("AUTHORITY_OWNERSHIP_NOT_SETTLED");
    }
    this.#ready = false;
    this.#gate.drain();
    this.#agent.destroy();
  }
}
