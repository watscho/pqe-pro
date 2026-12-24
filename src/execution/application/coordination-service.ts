import type { AuthorityToken } from "./distributed-ports.ts";
import type { Clock } from "./ports.ts";
import {
  assertControlDispatchOpen,
  type ControlDispatchBudget,
} from "./control-dispatch-budget.ts";
import { AuthorityError } from "./authority-error.ts";
import {
  controlCommandSchema,
  type ControlCommand,
  type WorkerGrant,
  type OutcomeLookup,
  type operationReceiptSchema,
  type operationIntentSchema,
  type registeredOperationIntentSchema,
  type runtimeBootSchema,
  type resourceIdentitySchema,
  type settlementSchema,
} from "../domain/control-contracts.ts";
import type * as z from "zod";
export type AuthenticatedOperationCommand = Exclude<ControlCommand, { readonly kind: "boot" }>;
export interface SharedControlStore {
  readonly healthy: boolean;
  elect(owner: string): Promise<AuthorityToken | null>;
  renew(token: AuthorityToken): Promise<void>;
  resign(token: AuthorityToken): Promise<void>;
  authenticate(generation: string, credential: string): Promise<boolean>;
  dispatchAuthenticatedOperation?(
    token: AuthorityToken,
    command: AuthenticatedOperationCommand,
    credential: string,
    budget?: ControlDispatchBudget,
  ): Promise<unknown>;
  bindBoot(
    token: AuthorityToken,
    commandId: string,
    body: z.infer<typeof runtimeBootSchema>,
  ): Promise<WorkerGrant>;
  begin(
    token: AuthorityToken,
    commandId: string,
    body: z.infer<typeof operationIntentSchema>,
  ): Promise<z.infer<typeof operationReceiptSchema>>;
  beginRegistered?(
    token: AuthorityToken,
    commandId: string,
    body: z.infer<typeof registeredOperationIntentSchema>,
  ): Promise<z.infer<typeof operationReceiptSchema>>;
  acquired(
    token: AuthorityToken,
    commandId: string,
    receipt: z.infer<typeof operationReceiptSchema>,
    identity: z.infer<typeof resourceIdentitySchema>,
  ): Promise<void>;
  settle(
    token: AuthorityToken,
    commandId: string,
    receipt: z.infer<typeof operationReceiptSchema>,
    report: z.infer<typeof settlementSchema>,
  ): Promise<void>;
  scopedAuthenticatedOutcome?(body: OutcomeLookup, credential: string): Promise<unknown>;
  scopedOutcome(
    commandId: string,
    hash: string,
    generation: string,
    requiresActive: boolean,
  ): Promise<unknown>;
}
export type ControlReply =
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false;
      readonly disposition: AuthorityError["disposition"];
      readonly code: AuthorityError["code"];
    };
export interface ControlEndpoint {
  readonly ready: boolean;
  dispatch(
    raw: ControlCommand,
    credential: string,
    budget?: ControlDispatchBudget,
  ): Promise<ControlReply>;
  lookup(body: OutcomeLookup, credential: string): Promise<unknown>;
}
/** Lease expiry permits a separate explicit election; it never removes allocations or retries business work. */
export class CoordinationService implements ControlEndpoint {
  #store: SharedControlStore;
  #clock: Clock;
  #renewEveryMs: number;
  #token: AuthorityToken | null = null;
  #stop: (() => void) | undefined;
  #renewing: Promise<void> | undefined;
  #closed = false;
  constructor(store: SharedControlStore, clock: Clock, renewEveryMs: number) {
    if (!Number.isSafeInteger(renewEveryMs) || renewEveryMs < 100) {
      throw new Error("INVALID_AUTHORITY_RENEWAL_INTERVAL");
    }
    this.#store = store;
    this.#clock = clock;
    this.#renewEveryMs = renewEveryMs;
  }
  get ready() {
    return !this.#closed && this.#token !== null && this.#store.healthy;
  }
  get token(): AuthorityToken | null {
    return this.#token;
  }
  async elect(owner: string): Promise<boolean> {
    if (this.#closed || this.#token) {
      throw new Error("AUTHORITY_ELECTION_STATE");
    }
    this.#token = await this.#store.elect(owner);
    if (this.#token) {
      this.#schedule();
    }
    return this.ready;
  }
  #schedule(): void {
    this.#stop = this.#clock.schedule(() => {
      const token = this.#token;
      if (!token || this.#closed) {
        return;
      }
      const operation = this.#store.renew(token);
      this.#renewing = operation;
      void operation.then(
        () => {
          this.#renewing = undefined;
          if (!this.#closed) {
            this.#schedule();
          }
        },
        (error: unknown) => {
          this.#renewing = undefined;

          if (
            error instanceof AuthorityError &&
            error.disposition === "not_started" &&
            error.code === "OVERLOADED" &&
            !this.#closed &&
            this.#store.healthy &&
            this.#token === token
          ) {
            // No renewal reached SQL. Keep the ordinary maintenance cadence; the store's
            // fresh transactional epoch/expiry check still rejects an expired lease.
            this.#schedule();

            return;
          }

          this.#token = null;
        },
      );
    }, this.#renewEveryMs);
  }
  async dispatch(
    raw: ControlCommand,
    credential: string,
    budget?: ControlDispatchBudget,
  ): Promise<ControlReply> {
    const command = controlCommandSchema.parse(raw);
    const token = this.#token;
    if (!this.ready || !token) {
      return { ok: false, disposition: "not_started", code: "CONTROL_UNAVAILABLE" };
    }
    let invoked = false;
    try {
      assertControlDispatchOpen(budget);

      if (command.kind !== "boot" && this.#store.dispatchAuthenticatedOperation) {
        invoked = true;
        return {
          ok: true,
          value: await this.#store.dispatchAuthenticatedOperation(
            token,
            command,
            credential,
            budget,
          ),
        };
      }
      const generation =
        command.kind === "boot" || command.kind === "begin" || command.kind === "begin_registered"
          ? command.body.generation
          : command.body.receipt.generation;
      if (!(await this.#store.authenticate(generation, credential))) {
        return { ok: false, disposition: "not_started", code: "GENERATION_FENCED" };
      }
      assertControlDispatchOpen(budget);
      invoked = true;

      switch (command.kind) {
        case "boot":
          return {
            ok: true,
            value: await this.#store.bindBoot(token, command.commandId, command.body),
          };
        case "begin":
          return {
            ok: true,
            value: await this.#store.begin(token, command.commandId, command.body),
          };
        case "begin_registered":
          if (!this.#store.beginRegistered) {
            return { ok: false, disposition: "not_started", code: "CONTROL_REJECTED" };
          }

          return {
            ok: true,
            value: await this.#store.beginRegistered(token, command.commandId, command.body),
          };
        case "acquired":
          await this.#store.acquired(
            token,
            command.commandId,
            command.body.receipt,
            command.body.identity,
          );
          return { ok: true, value: { committed: true } };
        case "settle":
          await this.#store.settle(
            token,
            command.commandId,
            command.body.receipt,
            command.body.report,
          );
          return { ok: true, value: { committed: true } };
      }
    } catch (error) {
      if (error instanceof AuthorityError) {
        return { ok: false, disposition: error.disposition, code: error.code };
      }
      return {
        ok: false,
        disposition: invoked ? "uncertain" : "not_started",
        code: "CONTROL_UNAVAILABLE",
      };
    }
  }
  async lookup(body: OutcomeLookup, credential: string): Promise<unknown> {
    if (!this.ready) {
      throw new AuthorityError("not_started", "GENERATION_FENCED");
    }
    if (this.#store.scopedAuthenticatedOutcome) {
      return await this.#store.scopedAuthenticatedOutcome(body, credential);
    }
    if (!(await this.#store.authenticate(body.generation, credential))) {
      throw new AuthorityError("not_started", "GENERATION_FENCED");
    }

    return await this.#store.scopedOutcome(
      body.commandId,
      body.hash,
      body.generation,
      body.requiresActive,
    );
  }
  async close(): Promise<void> {
    this.#closed = true;
    this.#stop?.();
    if (this.#renewing) {
      await this.#renewing.catch(() => undefined);
    }
    const token = this.#token;
    this.#token = null;
    if (token) {
      await this.#store.resign(token);
    }
  }
}
