import { isIP } from "node:net";
import type { Document } from "bson";
import * as z from "zod";
import { AdmissionError } from "../../application/admission.ts";
import type {
  SourceAdapter,
  SourceContext,
  SourceOperation,
  SourceSettlement,
} from "../../application/generic-contracts.ts";
import { delay, type Clock } from "../../application/ports.ts";
import { SourceFailure } from "../../application/source-failure.ts";
import {
  sourcePolicyShape,
  withSourceDefaults,
  type WithDefaults,
} from "../../application/source-settings.ts";
import { boundary, deferred, TaskFailure, untilAborted } from "../../application/task-boundary.ts";
import { identifier, plainBytes, snapshot, type Schema } from "../../domain/query-model.ts";
import type { MongodbAddress } from "./connection.ts";
import { MongodbRefusal, outage, refused, unusable } from "./failure.ts";
import { collectionName, CompiledQuery, type MongodbVariant } from "./query.ts";
import { ScramAccount } from "./scram.ts";
import { maximumAnswerBytes, MongodbSession, type MongodbAccess } from "./session.ts";
import { plainValue } from "./values.ts";

const maximumParameterBytes = 16384;
/** How long an unused connection stays open, as in the PostgreSQL source. */
const idleMs = 10_000;
/** The pause between two looks at a command that is being stopped. */
const observationMs = 25;

const host = z.string().refine((value) => addressOf(value) !== undefined);
const collection = z.string().regex(collectionName);
const tenantSchema = z.strictObject({
  tenantId: identifier,
  user: z.string().regex(/^[\w.@-]{1,128}$/u),
  /** Printable ASCII; other characters would need the SASLprep tables. */
  password: z.string().regex(/^[\x20-\x7e]{1,512}$/u),
  database: z.string().regex(/^[\w-]{1,63}$/u),
  /** The view of this tenant for each collection that it shares with others. */
  views: z.record(collection, collection).optional(),
});
type MongodbTenant = z.infer<typeof tenantSchema>;

export const mongodbSourceConfigSchema = z
  .strictObject({
    id: identifier,
    /** `host` or `host:port`, with a DNS name that matches the certificate. */
    hosts: z.array(host).min(1).max(7),
    /** Needed with more than one host. */
    replicaSet: z
      .string()
      .regex(/^[\w-]{1,128}$/u)
      .optional(),
    read: z.enum(["primary", "secondary"]).optional(),
    /** Defaults to the public authorities of Node.js. */
    ca: z.string().min(64).max(32768).optional(),
    /** The database that holds the users; the default is `admin`. */
    authDatabase: z
      .string()
      .regex(/^[\w-]{1,63}$/u)
      .optional(),
    capacity: z.number().int().min(1).max(6),
    rootReserve: z.number().int().min(0).max(5),
    /** "source" keeps an unproven settlement from closing the engine; optional groups only. */
    failureScope: z.enum(["engine", "source"]).optional(),
    /** Leases one tenant may hold; defaults to `capacity`. The reserve and queue scale with it. */
    tenantCapacity: z.number().int().min(1).max(6).optional(),
    maxQueuedTasks: z.number().int().nonnegative().max(128),
    maxDurationMs: z.number().int().min(1).max(1500),
    ...sourcePolicyShape,
    cleanupMs: z.number().int().min(1).max(1000),
    tenants: z.array(tenantSchema).min(1).max(128),
  })
  .refine(
    ({ hosts, replicaSet, tenants, capacity, rootReserve, tenantCapacity = capacity }) =>
      rootReserve < capacity &&
      tenantCapacity <= capacity &&
      new Set(hosts.map((value) => JSON.stringify(addressOf(value)))).size === hosts.length &&
      (hosts.length === 1 || replicaSet !== undefined) &&
      new Set(tenants.map(({ tenantId }) => tenantId)).size === tenants.length &&
      new Set(tenants.map(({ user }) => user)).size === tenants.length,
    "Expected distinct hosts with their replica set, distinct tenant IDs and readers, a root reserve below capacity and a tenant share within it",
  )
  .refine(
    ({ tenants }) => tenants.every((tenant) => separated(tenant, neighbours(tenant, tenants))),
    "Tenants that share a database need `views` for the same collections, each with its own view",
  );
export type MongodbSourceConfig = z.infer<typeof mongodbSourceConfigSchema>;

const requestSchema = z.strictObject({
  variant: identifier,
  parameters: z.record(z.string().max(64), z.unknown()),
});
const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const parametersSchema = z.record(z.string().max(64), z.union([scalar, z.array(scalar).max(1000)]));
const answerSchema = z.object({
  cursor: z.object({ firstBatch: z.array(z.unknown()) }),
});
const anyValue: Schema<unknown> = { parse: (value) => value };

interface Reader {
  readonly tenant: MongodbTenant;
  readonly account: ScramAccount;
  readonly access: MongodbAccess;
  readonly view: (collection: string) => string;
}
interface Registered {
  readonly variant: MongodbVariant;
  readonly query: CompiledQuery;
  /** Tenants whose collections were found; a view may be missing for one tenant only. */
  readonly checked: Set<string>;
}
interface Idle {
  readonly tenantId: string;
  readonly session: MongodbSession;
  readonly stop: () => void;
}
interface Call {
  readonly reader: Reader;
  readonly registered: Registered;
  readonly command: Document;
  readonly context: SourceContext;
  readonly signal: AbortSignal;
  readonly deadline: number;
}

/**
 * Reads documents through one user per tenant. A slot is free again when the server has answered
 * its command; a lost connection or a time limit alone proves nothing.
 */
export class MongodbSource implements SourceAdapter {
  readonly kind = "mongodb";
  readonly capacityScope = "local_and_remote";
  readonly cancellation = "active_cancel";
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
  readonly #config: MongodbSourceConfig;
  readonly #hosts: readonly MongodbAddress[];
  readonly #readers: ReadonlyMap<string, Reader>;
  readonly #variants = new Map<string, Registered>();
  readonly #idle = new Set<Idle>();
  /** The host that had the wanted role last; every search begins there. */
  #preferred = 0;
  #active = 0;
  #debt = 0;
  #closing = false;

  constructor(
    config: WithDefaults<MongodbSourceConfig, "cleanupMs">,
    variants: readonly MongodbVariant[],
  ) {
    this.#config = mongodbSourceConfigSchema.parse(
      withSourceDefaults(config, { capacity: 6, cleanupMs: 1000 }),
    );
    const { hosts, tenants, capacity, rootReserve } = this.#config;
    this.#hosts = hosts.map(addressOf).filter((host) => host !== undefined);
    this.#readers = new Map(tenants.map((tenant) => [tenant.tenantId, reader(tenant, tenants)]));
    this.id = this.#config.id;
    this.capacity = capacity;
    this.rootReserve = rootReserve;
    this.failureScope = this.#config.failureScope ?? "engine";
    this.tenantCapacity = this.#config.tenantCapacity ?? capacity;
    this.maxQueuedTasks = this.#config.maxQueuedTasks;
    this.maxDurationMs = this.#config.maxDurationMs;
    this.optionalAdmission = this.#config.optionalAdmission ?? "queue";
    if (this.#config.breaker) {
      this.breaker = this.#config.breaker;
    }
    for (const variant of variants) {
      identifier.parse(variant.id);
      if (
        this.#variants.has(variant.id) ||
        (variant.find === undefined) === (variant.aggregate === undefined) ||
        !Number.isSafeInteger(variant.maxRows) ||
        variant.maxRows < 1 ||
        variant.maxRows > this.maxBatchSize ||
        !Number.isSafeInteger(variant.maxBytes) ||
        variant.maxBytes < 2 ||
        variant.maxBytes > maximumAnswerBytes
      ) {
        throw new Error("INVALID_MONGODB_VARIANT");
      }
      const query = new CompiledQuery(variant);
      const registered = {
        variant: Object.freeze({ ...variant }),
        query,
        checked: new Set<string>(),
      };
      this.#variants.set(variant.id, Object.freeze(registered));
    }
  }

  healthy(): boolean {
    return this.#debt === 0 && !this.#closing;
  }

  snapshot(): Readonly<{ active: number; debt: number; idle: number }> {
    return Object.freeze({ active: this.#active, debt: this.#debt, idle: this.#idle.size });
  }

  /** Closes the unused connections; a running call closes its own when it ends. */
  async close(): Promise<void> {
    this.#closing = true;
    await Promise.all([...this.#idle].map((idle) => this.#retire(idle)));
  }

  start(input: unknown, context: SourceContext): SourceOperation {
    context.throwIfExpired();
    if (this.#debt > 0) {
      throw new TaskFailure("SOURCE_DEBT");
    }
    if (this.#closing || this.#active >= this.capacity) {
      throw new AdmissionError("OVERLOADED");
    }
    const { reader, registered, command } = this.#prepare(input, context.tenantId);
    const deadline = Math.min(context.deadlineAtMs, context.clock.now() + this.maxDurationMs);
    const task = boundary(context.clock, deadline, context.signal, "UPSTREAM_TIMEOUT");
    const settlement = deferred<SourceSettlement>();
    const call = { reader, registered, command, context, signal: task.signal, deadline };
    this.#active++;
    const result = Promise.resolve()
      .then(() => this.#run(call, settlement.resolve))
      .finally(() => task.dispose());
    return {
      result: untilAborted(result, task.signal),
      settled: settlement.promise,
      cancel: (reason) => task.cancel(reason),
    };
  }

  #prepare(input: unknown, tenantId: string): Pick<Call, "reader" | "registered" | "command"> {
    const reader = this.#readers.get(tenantId);
    const request = requestSchema.safeParse(input);
    const registered = request.success ? this.#variants.get(request.data.variant) : undefined;
    try {
      if (!reader || !request.success || !registered) {
        throw new Error("UNREGISTERED_MONGODB_TENANT_OR_VARIANT");
      }
      const parsed = registered.variant.parameters.parse(request.data.parameters);
      const values = snapshot(parametersSchema, parsed, maximumParameterBytes);
      return { reader, registered, command: registered.query.command(values, reader.view) };
    } catch (cause) {
      if (cause instanceof SourceFailure) {
        throw cause;
      }
      throw new SourceFailure("invalid_response", "INVALID_RESULT", { cause });
    }
  }

  async #run(call: Call, settle: (report: SourceSettlement) => void): Promise<readonly unknown[]> {
    const { reader, context, signal } = call;
    let session: MongodbSession | undefined;
    let identity: Readonly<Record<string, string | number>> | undefined;
    let registration: Promise<void> | undefined;
    let proven = true;
    let reusable = true;
    let rows: readonly unknown[];
    try {
      this.#check(call);
      session = await this.#checkout(call);
      this.#check(call);
      identity = session.identity();
      registration = context.acquired(identity);
      await untilAborted(registration, signal);
      registration = undefined;
      this.#check(call);
      rows = await this.#read(call, session);
    } catch (error) {
      if (error instanceof MongodbRefusal && error.departed) {
        reusable = false;
        this.#leave();
      }
      if (signal.aborted || error instanceof TaskFailure) {
        throw error;
      }
      throw outage();
    } finally {
      if (session) {
        proven = await this.#settled(session, context.clock);
        if (!proven || !reusable || !session.connection.usable() || this.#closing) {
          await session.connection.close();
        }
      }
      // Cancellation can interrupt the logical wait above. Join the original registration before
      // returning the slot or sending settle.
      if (registration) {
        await Promise.allSettled([registration]);
      }
      this.#active--;
      if (!proven) {
        this.#debt++;
      }
      if (session?.connection.usable()) {
        this.#keep(session, reader.tenant.tenantId, context.clock);
      }
      settle({
        state: proven ? "settled" : "debt",
        unknownRemoteOutcomes: 0,
        ...(identity && { resourceIdentity: identity }),
      });
    }
    if (!proven) {
      throw new TaskFailure("SOURCE_DEBT");
    }
    this.#check(call);
    return rows;
  }

  #check({ signal, context, deadline }: Call): void {
    signal.throwIfAborted();
    if (context.clock.now() >= deadline) {
      throw new TaskFailure("UPSTREAM_TIMEOUT");
    }
  }

  async #read(call: Call, session: MongodbSession): Promise<readonly unknown[]> {
    const { reader, registered, signal, context, deadline } = call;
    const { variant, query, checked } = registered;
    const { tenantId, database } = reader.tenant;
    const remainingMs = () => Math.max(1, Math.floor(deadline - context.clock.now()));
    if (!checked.has(tenantId)) {
      const names = [...new Set([...query.collections].map(reader.view))];
      const missing = await untilAborted(session.missing(names, database, remainingMs()), signal);
      if (missing.length > 0) {
        throw refused(`MONGODB_COLLECTION_MISSING: ${variant.id} ${missing.join(" ")}`);
      }
      checked.add(tenantId);
      this.#check(call);
    }
    const preference = this.#config.read === "secondary" && {
      $readPreference: { mode: "secondaryPreferred" },
    };
    const command = { ...call.command, maxTimeMS: remainingMs(), ...preference };
    const answer = await untilAborted(session.run(command, database, variant.id), signal);
    const parsed = answerSchema.safeParse(answer);
    if (!parsed.success) {
      throw unusable();
    }
    if (session.remainder() === "cursor") {
      // The server stopped before the limit, because the next document would not have fitted.
      throw new SourceFailure("invalid_response", "RESPONSE_LIMIT");
    }
    return rowsOf(parsed.data.cursor.firstBatch, variant);
  }

  /** Takes an unused connection of the tenant, or opens one within the capacity of the source. */
  async #checkout(call: Call): Promise<MongodbSession> {
    const { tenantId } = call.reader.tenant;
    for (const idle of [...this.#idle].reverse()) {
      if (idle.tenantId === tenantId) {
        this.#idle.delete(idle);
        idle.stop();
        if (idle.session.connection.usable()) {
          return idle.session;
        }
      }
    }
    while (this.#idle.size > 0 && this.#idle.size + this.#active > this.capacity) {
      const [oldest] = this.#idle;
      if (oldest) {
        await this.#retire(oldest);
      }
    }
    return await this.#open(call);
  }

  /** Asks the hosts in turn. No query is sent before one of them has the wanted role. */
  async #open({ reader, context: { clock }, signal, deadline }: Call): Promise<MongodbSession> {
    const count = this.#hosts.length;
    const first = this.#preferred;
    for (let step = 0; step < count; step++) {
      const index = (first + step) % count;
      const host = this.#hosts[index];
      if (!host) {
        break;
      }
      // A host that does not answer at all must leave time for the others.
      const shareMs = Math.max(0, deadline - clock.now()) / (count - step);
      const share = boundary(clock, clock.now() + shareMs, signal, "UPSTREAM_TIMEOUT");
      try {
        const role = this.#config.read ?? "primary";
        const session = await MongodbSession.open(this.#login(reader, host, role), share.signal);
        if (session) {
          this.#preferred = index;
          return await this.#admitted(session, reader, share.signal);
        }
      } catch (error) {
        if (signal.aborted || (error instanceof SourceFailure && error.category === "rejected")) {
          throw error;
        }
      } finally {
        share.dispose();
      }
      this.#preferred = (index + 1) % count;
    }
    throw outage();
  }

  /** The database separates the tenants, so its grants are checked before the first query. */
  async #admitted(
    session: MongodbSession,
    { access }: Reader,
    signal: AbortSignal,
  ): Promise<MongodbSession> {
    let excess: string | undefined;
    try {
      excess = await untilAborted(session.excess(access), signal);
    } catch (error) {
      await session.connection.close();
      throw error;
    }
    if (excess !== undefined) {
      await session.connection.close();
      throw refused(`MONGODB_USER_TOO_POWERFUL: ${excess}`);
    }
    return session;
  }

  #login(
    { account }: Reader,
    host: MongodbAddress,
    role: MongodbSession["login"]["role"],
  ): MongodbSession["login"] {
    const { ca, replicaSet, authDatabase = "admin" } = this.#config;
    return { address: host, ca, account, authDatabase, replicaSet, role };
  }

  /** The member lost its role: its other connections are of no use either. */
  #leave(): void {
    this.#preferred = (this.#preferred + 1) % this.#hosts.length;
    for (const idle of this.#idle) {
      void this.#retire(idle);
    }
  }

  #keep(session: MongodbSession, tenantId: string, clock: Clock): void {
    const idle: Idle = {
      tenantId,
      session,
      stop: clock.schedule(() => void this.#retire(idle), idleMs),
    };
    this.#idle.add(idle);
    void session.connection.ended.then(() => this.#retire(idle));
  }

  async #retire(idle: Idle): Promise<void> {
    if (this.#idle.delete(idle)) {
      idle.stop();
      await idle.session.connection.close();
    }
  }

  /** True only with proof that the server has nothing left to do for this session. */
  async #settled(session: MongodbSession, clock: Clock): Promise<boolean> {
    if (session.remainder() === "none") {
      return true;
    }
    const cleanup = boundary(
      clock,
      clock.now() + this.#config.cleanupMs,
      new AbortController().signal,
      "UPSTREAM_TIMEOUT",
    );
    const { connection } = session;
    try {
      const ended = !connection.waiting() || (await this.#stop(session, clock, cleanup.signal));
      if (!ended) {
        // Without a second connection the answer itself is still a proof.
        await untilAborted(Promise.race([connection.answered, connection.ended]), cleanup.signal);
        if (connection.waiting()) {
          return false;
        }
      }
      await untilAborted(session.read(), cleanup.signal);
      if (session.remainder() !== "none") {
        await this.#release(session, cleanup.signal);
      }
      return true;
    } catch {
      return false;
    } finally {
      cleanup.dispose();
    }
  }

  /**
   * Kills the running command from a second connection of the same user. True if the command was
   * seen and is gone. Otherwise only its answer can still prove the end.
   */
  async #stop(session: MongodbSession, clock: Clock, signal: AbortSignal): Promise<boolean> {
    const { connection } = session;
    const search = boundary(
      clock,
      clock.now() + this.#config.cleanupMs,
      signal,
      "UPSTREAM_TIMEOUT",
    );
    void connection.answered.then(() => search.cancel(new TaskFailure("ANSWERED")));
    let control: MongodbSession | undefined;
    try {
      control = await this.#control(session, search.signal);
      for (let seen = false; connection.waiting();) {
        const operations = await untilAborted(control.operationsOf(session), signal);
        for (const operation of operations) {
          seen = true;
          await untilAborted(control.kill(operation), signal);
        }
        if (operations.length === 0 && !connection.usable() && connection.waiting()) {
          // A missing command that nobody saw may still be on its way to the server.
          return seen;
        }
        await delay(clock, observationMs, search.signal).catch(() => undefined);
        signal.throwIfAborted();
      }
      return true;
    } catch {
      return !connection.waiting();
    } finally {
      search.dispose();
      await control?.connection.close();
    }
  }

  async #release(session: MongodbSession, signal: AbortSignal): Promise<void> {
    if (session.connection.usable()) {
      await untilAborted(session.release(session), signal);
      return;
    }
    const control = await this.#control(session, signal);
    try {
      await untilAborted(control.release(session), signal);
    } finally {
      await control.connection.close();
    }
  }

  /** Another connection of the same user to the same server process. */
  async #control(session: MongodbSession, signal: AbortSignal): Promise<MongodbSession> {
    const control = await MongodbSession.open({ ...session.login, role: "any" }, signal);
    if (control?.processId !== session.processId) {
      await control?.connection.close();
      throw outage();
    }
    return control;
  }
}

function addressOf(value: string): MongodbAddress | undefined {
  const [, name = "", digits = "27017"] = /^([^:]{1,253})(?::(\d{1,5}))?$/u.exec(value) ?? [];
  const port = Number(digits);
  return z.hostname().safeParse(name).success && !isIP(name) && port >= 1 && port <= 65535
    ? { host: name.toLowerCase(), port }
    : undefined;
}

/** The other tenants of the same database; MongoDB does not allow names that differ in case only. */
function neighbours(
  tenant: MongodbTenant,
  tenants: readonly MongodbTenant[],
): readonly MongodbTenant[] {
  const database = tenant.database.toLowerCase();
  return tenants.filter((other) => other !== tenant && other.database.toLowerCase() === database);
}
function separated(tenant: MongodbTenant, others: readonly MongodbTenant[]): boolean {
  const names = Object.keys(tenant.views ?? {});
  const own = new Set(Object.values(tenant.views ?? {}));
  return (
    others.length === 0 ||
    (names.length > 0 &&
      names.every((name) => !own.has(name)) &&
      others.every(({ views = {} }) => {
        const theirs = Object.keys(views);
        return (
          theirs.length === names.length &&
          names.every((name) => Object.hasOwn(views, name)) &&
          Object.values(views).every((view) => !own.has(view))
        );
      }))
  );
}
function reader(tenant: MongodbTenant, tenants: readonly MongodbTenant[]): Reader {
  const others = neighbours(tenant, tenants);
  const views = tenant.views ?? {};
  return Object.freeze({
    tenant,
    account: new ScramAccount(tenant.user, tenant.password),
    access: {
      database: tenant.database,
      shared: others.length > 0,
      forbidden: new Set([
        ...Object.keys(views),
        ...others.flatMap((other) => Object.values(other.views ?? {})),
      ]),
    },
    view: (name: string) => (Object.hasOwn(views, name) ? views[name] : undefined) ?? name,
  });
}

function rowsOf(documents: readonly unknown[], variant: MongodbVariant): readonly unknown[] {
  if (documents.length > variant.maxRows) {
    throw new SourceFailure("invalid_response", "RESPONSE_LIMIT");
  }
  let bytes = 2;
  const rows = documents.map((document, index) => {
    let row: unknown;
    try {
      row = variant.row.parse(plainValue(document));
      bytes += plainBytes(row) + (index === 0 ? 0 : 1);
    } catch (cause) {
      throw cause instanceof SourceFailure
        ? cause
        : new SourceFailure("invalid_response", "INVALID_RESULT", { cause });
    }
    if (bytes > variant.maxBytes) {
      throw new SourceFailure("invalid_response", "RESPONSE_LIMIT");
    }
    return snapshot(anyValue, row, variant.maxBytes);
  });
  return Object.freeze(rows);
}
