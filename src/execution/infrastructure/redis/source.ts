import { connect } from "node:tls";
import * as z from "zod";
import { AdmissionError } from "../../application/admission.ts";
import type {
  SourceAdapter,
  SourceContext,
  SourceOperation,
  SourceSettlement,
} from "../../application/generic-contracts.ts";
import { certificateFailure, SourceFailure } from "../../application/source-failure.ts";
import {
  sourcePolicyShape,
  withSourceDefaults,
  type WithDefaults,
} from "../../application/source-settings.ts";
import { boundary, deferred, TaskFailure, untilAborted } from "../../application/task-boundary.ts";
import { identifier, snapshot } from "../../domain/query-model.ts";
import { command, RedisReply } from "./resp.ts";

const segment = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u);
const tenant = z.strictObject({
  tenantId: identifier,
  namespace: segment,
  username: segment.refine((value) => value !== "default"),
  password: z.string().min(1).max(512),
});
const lookup = z.strictObject({ id: identifier, command: z.enum(["GET", "HMGET"]), key: segment });
export type RedisLookup = z.infer<typeof lookup>;
const invocation = z.strictObject({ lookup: identifier, ids: z.array(identifier).min(1).max(50) });

export const redisSourceConfigSchema = z
  .strictObject({
    id: identifier,
    host: z.union([z.ipv4(), z.ipv6()]),
    port: z.number().int().min(1).max(65535),
    servername: z.hostname().max(253),
    ca: z.string().min(64).max(32768),
    tenants: z.array(tenant).min(1).max(128),
    capacity: z.number().int().min(1).max(6),
    rootReserve: z.number().int().min(0).max(5),
    /** "source" keeps an unproven settlement from closing the engine; optional groups only. */
    failureScope: z.enum(["engine", "source"]).optional(),
    /** Leases one tenant may hold; defaults to `capacity`. The reserve and queue scale with it. */
    tenantCapacity: z.number().int().min(1).max(6).optional(),
    maxQueuedTasks: z.number().int().nonnegative().max(128),
    maxDurationMs: z.number().int().min(1).max(1500),
    ...sourcePolicyShape,
  })
  .refine(
    ({ tenants, capacity, rootReserve, tenantCapacity = capacity }) =>
      rootReserve < capacity &&
      tenantCapacity <= capacity &&
      (["tenantId", "namespace", "username"] as const).every(
        (field) => new Set(tenants.map((t) => t[field])).size === tenants.length,
      ),
  );
export type RedisSourceConfig = z.infer<typeof redisSourceConfigSchema>;

export class RedisSource implements SourceAdapter {
  readonly kind = "redis";
  readonly capacityScope = "local_io";
  readonly cancellation = "local_abort";
  readonly maxBatchSize = 50;
  readonly id: string;
  readonly capacity: number;
  readonly rootReserve: number;
  readonly failureScope: "engine" | "source";
  readonly tenantCapacity: number;
  readonly maxQueuedTasks: number;
  readonly maxDurationMs: number;
  readonly optionalAdmission: NonNullable<SourceAdapter["optionalAdmission"]>;
  readonly breaker?: NonNullable<SourceAdapter["breaker"]>;
  readonly #config: RedisSourceConfig;
  readonly #lookups = new Map<string, RedisLookup>();
  #active = 0;
  #debt = 0;
  #businessRequests = 0;

  constructor(raw: WithDefaults<RedisSourceConfig, "port">, lookups: readonly RedisLookup[]) {
    const config = redisSourceConfigSchema.parse(
      withSourceDefaults(raw, { capacity: 6, port: 6379 }),
    );
    this.#config = config;
    this.id = config.id;
    this.capacity = config.capacity;
    this.rootReserve = config.rootReserve;
    this.failureScope = config.failureScope ?? "engine";
    this.tenantCapacity = config.tenantCapacity ?? config.capacity;
    this.maxQueuedTasks = config.maxQueuedTasks;
    this.maxDurationMs = config.maxDurationMs;
    this.optionalAdmission = config.optionalAdmission ?? "queue";
    if (config.breaker) {
      this.breaker = config.breaker;
    }
    for (const item of z.array(lookup).min(1).max(128).parse(lookups)) {
      if (this.#lookups.has(item.id)) {
        throw new Error("DUPLICATE_REDIS_LOOKUP");
      }
      this.#lookups.set(item.id, item);
    }
  }

  healthy() {
    return this.#debt === 0;
  }
  snapshot() {
    return Object.freeze({
      active: this.#active,
      debt: this.#debt,
      businessRequests: this.#businessRequests,
    });
  }

  start(raw: unknown, context: SourceContext): SourceOperation {
    context.throwIfExpired();
    const deadline = Math.min(context.deadlineAtMs, context.clock.now() + this.maxDurationMs);
    if (!this.healthy()) {
      throw new TaskFailure("SOURCE_DEBT");
    }
    if (this.#active >= this.capacity) {
      throw new AdmissionError("OVERLOADED");
    }
    const config = this.#config;
    const account = config.tenants.find((t) => t.tenantId === context.tenantId);
    if (!account) {
      throw new SourceFailure("rejected", "UPSTREAM_ERROR");
    }
    let input;
    try {
      input = snapshot(invocation, raw, 16384);
    } catch (cause) {
      throw new SourceFailure("invalid_response", "INVALID_RESULT", { cause });
    }
    const { ids } = input;
    const plan = this.#lookups.get(input.lookup);
    const first = ids[0];
    if (
      first === undefined ||
      !plan ||
      (plan.command === "GET" && ids.length !== 1) ||
      new Set(ids).size !== ids.length
    ) {
      throw new SourceFailure("invalid_response", "INVALID_RESULT", {
        cause: new Error(plan ? "INVALID_LOOKUP_IDS" : "UNREGISTERED_LOOKUP"),
      });
    }
    const key = account.namespace + ":" + plan.key;
    const packet = command(
      plan.command === "GET" ? ["GET", key + ":" + first] : ["HMGET", key, ...ids],
    );
    const auth = command(["AUTH", account.username, account.password]);
    const task = boundary(context.clock, deadline, context.signal, "UPSTREAM_TIMEOUT");
    const settlement = deferred<SourceSettlement>();
    const closed = deferred<undefined>();
    let sent = false;
    let terminal = false;
    let proven = true;
    this.#active++;
    const check = () => {
      task.signal.throwIfAborted();
      if (context.clock.now() >= deadline) {
        throw new TaskFailure("UPSTREAM_TIMEOUT");
      }
    };
    const result = Promise.resolve()
      .then(async () => {
        let socket: ReturnType<typeof connect> | undefined;
        try {
          check();
          const exchange = new Promise<(string | null)[]>((resolve, reject) => {
            let reply = new RedisReply("OK");
            let done = false;
            const failed = (error: unknown) => {
              if (!done) {
                done = true;
                reject(
                  error instanceof TaskFailure
                    ? error
                    : (certificateFailure(error) ??
                        new SourceFailure("transport", "UPSTREAM_ERROR")),
                );
              }
            };
            const connection = connect({
              host: config.host,
              port: config.port,
              servername: config.servername,
              ca: config.ca,
              minVersion: "TLSv1.2",
              rejectUnauthorized: true,
            });
            socket = connection;
            connection.once("close", () => {
              closed.resolve(undefined);
              failed(undefined);
            });
            connection.on("error", failed);
            connection.once("secureConnect", () => {
              if (done) {
                return;
              }
              try {
                check();
                connection.write(auth);
              } catch (error) {
                failed(error);
              }
            });
            connection.on("data", (chunk: Buffer) => {
              if (done) {
                return;
              }
              try {
                check();
                const decoded = reply.push(chunk);
                if (!decoded) {
                  return;
                }
                if (sent) {
                  terminal = true;
                }
                if (decoded.error) {
                  throw decoded.mistake === undefined
                    ? new SourceFailure("server", "UPSTREAM_ERROR")
                    : new SourceFailure("rejected", "UPSTREAM_ERROR", {
                        cause: new Error(`Redis ${decoded.mistake}`),
                      });
                }
                if (!sent) {
                  reply = new RedisReply(plan.command === "GET" ? "bulk" : ids.length);
                  sent = true;
                  this.#businessRequests++;
                  connection.write(packet);
                } else {
                  done = true;
                  resolve(decoded.values);
                }
              } catch (error) {
                failed(error);
              }
            });
          });
          const values = await untilAborted(exchange, task.signal);
          check();
          return values.map((value, index) => ({ id: ids[index], value }));
        } finally {
          if (socket) {
            socket.destroy();
            const cleanup = boundary(
              context.clock,
              context.clock.now() + 1000,
              new AbortController().signal,
              "UPSTREAM_TIMEOUT",
            );
            try {
              await untilAborted(closed.promise, cleanup.signal);
            } catch {
              proven = false;
            } finally {
              cleanup.dispose();
            }
          }
          auth.fill(0);
          task.dispose();
          if (proven) {
            this.#active--;
          } else {
            this.#debt++;
          }
          settlement.resolve({
            state: proven ? "settled" : "debt",
            unknownRemoteOutcomes: sent && !terminal ? 1 : 0,
          });
        }
      })
      .then((value) => {
        if (!proven) {
          throw new TaskFailure("SOURCE_DEBT");
        }
        check();
        return value;
      });
    return {
      result: untilAborted(result, task.signal),
      settled: settlement.promise,
      cancel: (reason) => task.cancel(reason),
    };
  }
}
