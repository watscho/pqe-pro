import { Agent } from "node:https";
import * as z from "zod";
import type { Clock } from "../../application/ports.ts";
import type { SettlementProbe } from "../../application/distributed-ports.ts";
import { FairAdmission } from "../../application/admission.ts";
import type { HttpSourceConfig } from "../http/source.ts";
import { httpSourceConfigSchema } from "../http/source.ts";
import { boundedHttps } from "../http/bounded-https.ts";
import { resourceIdentitySchema } from "../../domain/control-contracts.ts";
const remoteIdentity = z.strictObject({
  providerId: z.uuid(),
  operationId: z.string().regex(/^[a-f0-9]{64}$/u),
  generation: z.uuid(),
  capacityScope: z.literal("local_and_remote"),
});
const localIdentity = z.strictObject({
  operationId: z.string().regex(/^[a-f0-9]{64}$/u),
  generation: z.uuid(),
  capacityScope: z.literal("local_io"),
});
const terminal = z.strictObject({
  state: z.literal("settled"),
  receipt: z.strictObject({
    providerId: z.uuid(),
    operationId: z.string(),
    revision: z.number().int().positive(),
  }),
  outcome: z.enum(["ready", "cancelled", "rejected"]),
  value: z.unknown(),
});
/** Called only after verified irreversible runtime fencing. A cancel ACK never releases remote capacity. */
export class SourceSettlementProbe implements SettlementProbe {
  #postgres: SettlementProbe;
  #providers = new Map<string, Extract<HttpSourceConfig, { capacityScope: "local_and_remote" }>>();
  #agent = new Agent({ keepAlive: true, maxSockets: 1, maxTotalSockets: 1, maxFreeSockets: 1 });
  #gate: FairAdmission;
  #clock: Clock;
  #failed = false;
  constructor(postgres: SettlementProbe, providers: readonly HttpSourceConfig[], clock: Clock) {
    this.#postgres = postgres;
    this.#clock = clock;
    this.#gate = new FairAdmission(1, 16, 0, clock);
    for (const raw of providers) {
      const config = httpSourceConfigSchema.parse(raw);
      if (config.capacityScope !== "local_and_remote" || this.#providers.has(config.providerId)) {
        throw new Error("INVALID_SETTLEMENT_PROVIDER_REGISTRY");
      }
      this.#providers.set(config.providerId, config);
    }
  }
  get healthy(): boolean {
    return !this.#failed && (this.#postgres.healthy ?? true);
  }
  async verify(identity: Readonly<Record<string, string | number>>): Promise<boolean> {
    return await this.verifyAll([identity]);
  }
  async verifyAll(
    identities: readonly Readonly<Record<string, string | number>>[],
  ): Promise<boolean> {
    if (!this.healthy || identities.length > 65536) {
      return false;
    }
    if (identities.some((identity) => !resourceIdentitySchema.safeParse(identity).success)) {
      return false;
    }
    const pg = identities.filter((identity) => typeof identity.serverId === "string");
    if (!(await this.#postgres.verifyAll(pg))) {
      return false;
    }
    for (const identity of identities) {
      if (typeof identity.serverId === "string" || localIdentity.safeParse(identity).success) {
        continue;
      }
      const remote = remoteIdentity.safeParse(identity);
      if (!remote.success) {
        return false;
      }
      const config = this.#providers.get(remote.data.providerId);
      if (!config) {
        return false;
      }
      let lease;
      try {
        const deadline = this.#clock.now() + config.remoteDurationMs + config.guardMs;
        lease = await this.#gate.acquire({
          tenant: "recovery",
          root: true,
          deadline,
          signal: new AbortController().signal,
        });
        const call = (cancel: boolean) =>
          boundedHttps({
            url: new URL(
              `${config.endpoint.replace(/\/$/u, "")}/v1/operations/${remote.data.operationId}${cancel ? "/cancel" : ""}`,
            ),
            ca: config.ca,
            ...(config.servername ? { servername: config.servername } : {}),
            token: config.token,
            method: cancel ? "POST" : "GET",
            ...(cancel
              ? {
                  input: {
                    operationId: remote.data.operationId,
                    generation: remote.data.generation,
                  },
                }
              : {}),
            maxBytes: 65536,
            signal: new AbortController().signal,
            deadline,
            clock: this.#clock,
            agent: this.#agent,
          });
        await call(true);
        const status = terminal.safeParse(await call(false));
        if (
          !status.success ||
          status.data.receipt.providerId !== remote.data.providerId ||
          status.data.receipt.operationId !== remote.data.operationId
        ) {
          return false;
        }
      } catch {
        return false;
      } finally {
        lease?.release();
      }
    }
    return true;
  }
  close(): void {
    this.#failed = true;
    this.#gate.drain();
    this.#agent.destroy();
  }
}
