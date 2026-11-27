import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { TLSSocket } from "node:tls";
import { Client } from "pg";
import { z } from "zod";
import { connectionConfig } from "./profiles.mjs";
import { observeNativeReadSet } from "./native-read-set.ts";
import { assertNativeAuditIdle } from "./native-audit-idle.ts";

const identitySchema = z.strictObject({
  pid: z.number().int().positive().max(2147483647),
  started_us: z.string().regex(/^[1-9][0-9]{0,18}$/u),
  application_name: z.string().min(1).max(63),
  database: z.string().min(1).max(63),
  role: z.literal("pqe_pro_owner"),
  server_id: z.uuid(),
  version: z.number().int().min(170000).max(179999),
  tls: z.literal(true),
  default_read_only: z.enum(["on", "off"]),
  transaction_read_only: z.enum(["on", "off"]),
  mutex: z.boolean(),
  parallel_workers: z.number().int().nonnegative().max(1024),
});
export type NativeAuditIdentity = Readonly<z.infer<typeof identitySchema>>;

const identitySql = `SELECT pg_backend_pid() AS pid,
  floor(extract(epoch FROM a.backend_start)*1000000)::bigint::text AS started_us,
  a.application_name,current_database() AS database,current_user AS role,
  (SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS server_id,
  current_setting('server_version_num')::integer AS version,
  (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS tls,
  current_setting('default_transaction_read_only') AS default_read_only,
  current_setting('transaction_read_only') AS transaction_read_only,
  current_setting('max_parallel_workers_per_gather')::integer AS parallel_workers,
  EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid()
    AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
    AND classid=1347503414::oid AND objid=6::oid AND objsubid=2
    AND mode='ExclusiveLock' AND granted) AS mutex
  FROM pg_stat_activity a WHERE a.pid=pg_backend_pid()`;

const brand = Symbol("native-audit-readers");
export interface NativeAuditReaders {
  readonly [brand]: true;
  readonly owner: Client;
  readonly operations: Client;
  readonly outcomes: Client;
}

interface RegisteredReaders {
  readonly scope: NativeAuditReaders;
  readonly identities: readonly NativeAuditIdentity[];
  readonly clients: readonly Client[];
  readonly transports: readonly { failed: boolean }[];
}

const registered = new WeakMap<object, RegisteredReaders>();
const auditOwners = new WeakSet<Client>();

function assertVerifiedTransport(client: Client): void {
  const connection: unknown = Reflect.get(client, "connection");
  assert.ok(typeof connection === "object" && connection !== null);
  const stream: unknown = Reflect.get(connection, "stream");
  assert.ok(stream instanceof TLSSocket, "NATIVE_AUDIT_TLS_REQUIRED");
  assert.equal(stream.authorized, true, "NATIVE_AUDIT_TLS_UNVERIFIED");
  assert.equal(stream.destroyed, false, "NATIVE_AUDIT_TLS_CLOSED");
}

async function identity(client: Client): Promise<NativeAuditIdentity> {
  assertVerifiedTransport(client);
  const rows = z
    .array(identitySchema)
    .length(1)
    .parse((await client.query(identitySql)).rows);
  const value = rows[0];
  assert.ok(value);
  assertVerifiedTransport(client);
  return Object.freeze(value);
}

/** Only a live, constructor-verified set may exempt its exact sessions from peer absence. */
export function nativeAuditReaderObservation(scope: unknown, client: Client) {
  assert.ok(typeof scope === "object" && scope !== null, "NATIVE_AUDIT_READERS_REQUIRED");
  const state = registered.get(scope);
  assert.ok(state, "NATIVE_AUDIT_READERS_NOT_LIVE");
  const index = state.clients.indexOf(client);
  assert.ok(index >= 0, "NATIVE_AUDIT_FOREIGN_CLIENT");
  assert.equal(state.identities.length, 3, "NATIVE_AUDIT_READER_COUNT");

  for (const member of state.clients) {
    assertVerifiedTransport(member);
  }
  assert.ok(
    state.transports.every((value) => !value.failed),
    "NATIVE_AUDIT_READER_TRANSPORT",
  );
  assertNativeAuditIdle(client);
  const current = state.identities[index];
  const owner = state.identities[0];
  assert.ok(current && owner);

  return Object.freeze({ current, owner, identities: state.identities });
}

/** Three audit-only sessions consume the existing operator reservation, never worker admission. */
export async function withNativeAuditReaders<T>(input: {
  readonly owner: Client;
  readonly expected: { readonly database: string; readonly id: string };
  readonly verifyBoundary: () => Promise<void>;
  readonly work: (readers: NativeAuditReaders) => Promise<T>;
}): Promise<T> {
  assert.equal(auditOwners.has(input.owner), false, "NATIVE_AUDIT_OWNER_ALREADY_ACTIVE");
  auditOwners.add(input.owner);

  const managed: Client[] = [];
  const transports: { failed: boolean }[] = [];
  let scope: NativeAuditReaders | undefined;
  let originalIdentity: NativeAuditIdentity | undefined;
  let originalReadOnly: "on" | "off" | undefined;
  let outcome: { status: "fulfilled"; value: T } | { status: "rejected"; reason: unknown };
  const cleanupFailures: unknown[] = [];

  try {
    await input.verifyBoundary();
    const original = await identity(input.owner);
    originalIdentity = original;
    assert.equal(original.database, input.expected.database, "NATIVE_AUDIT_DATABASE");
    assert.equal(original.server_id, input.expected.id, "NATIVE_AUDIT_SERVER");
    assert.equal(original.mutex, true, "NATIVE_AUDIT_OWNER_MUTEX");
    originalReadOnly = original.default_read_only;
    await input.owner.query(
      "SELECT set_config('default_transaction_read_only','on',false),set_config('max_parallel_workers_per_gather','0',false)",
    );

    const configuration = await connectionConfig("control", "pqe_pro_owner");
    for (const name of ["operations", "outcomes"]) {
      const transport = { failed: false };
      const client = new Client({
        ...configuration,
        application_name: `pqe.audit.${name}.${randomUUID().replaceAll("-", "")}`,
        connectionTimeoutMillis: 1000,
        statement_timeout: 2000,
        query_timeout: 3000,
        options:
          "-c default_transaction_read_only=on -c lock_timeout=500 -c idle_in_transaction_session_timeout=2000 -c transaction_timeout=10000 -c timezone=UTC -c max_parallel_workers_per_gather=0",
      });
      client.on("error", () => {
        transport.failed = true;
      });
      managed.push(client);
      transports.push(transport);
    }
    await input.verifyBoundary();
    await observeNativeReadSet(managed.map((client) => client.connect()));
    const identities = await observeNativeReadSet([
      identity(input.owner),
      ...managed.map((client) => identity(client)),
    ]);
    assert.equal(identities.length, 3, "NATIVE_AUDIT_READER_COUNT");
    assert.equal(
      new Set(identities.map((value) => value.pid)).size,
      3,
      "NATIVE_AUDIT_DUPLICATE_PID",
    );

    const currentOwner = identities[0];
    assert.ok(currentOwner);
    assert.equal(currentOwner.pid, original.pid, "NATIVE_AUDIT_OWNER_CHANGED");
    assert.equal(currentOwner.started_us, original.started_us, "NATIVE_AUDIT_OWNER_CHANGED");
    assert.equal(
      currentOwner.application_name,
      original.application_name,
      "NATIVE_AUDIT_OWNER_CHANGED",
    );

    for (const [index, member] of identities.entries()) {
      assert.equal(member.database, original.database, "NATIVE_AUDIT_DATABASE");
      assert.equal(member.server_id, original.server_id, "NATIVE_AUDIT_SERVER");
      assert.equal(member.version, original.version, "NATIVE_AUDIT_VERSION");
      assert.equal(member.default_read_only, "on", "NATIVE_AUDIT_READ_WRITE_SESSION");
      assert.equal(member.transaction_read_only, "on", "NATIVE_AUDIT_READ_WRITE_TRANSACTION");
      assert.equal(member.parallel_workers, 0, "NATIVE_AUDIT_PARALLEL_WORKERS_ENABLED");
      assert.equal(member.mutex, index === 0, "NATIVE_AUDIT_MUTEX_OWNER");
    }
    const operations = managed[0];
    const outcomes = managed[1];
    assert.ok(operations && outcomes);
    scope = Object.freeze({ [brand]: true as const, owner: input.owner, operations, outcomes });
    registered.set(scope, {
      scope,
      identities: Object.freeze(identities),
      clients: Object.freeze([input.owner, ...managed]),
      transports,
    });
    await input.verifyBoundary();
    outcome = { status: "fulfilled", value: await input.work(scope) };
  } catch (reason) {
    outcome = { status: "rejected", reason };
  } finally {
    if (scope) {
      registered.delete(scope);
    }
    const closed = await Promise.allSettled(managed.map((client) => client.end()));
    for (const result of closed) {
      if (result.status === "rejected") {
        cleanupFailures.push(result.reason);
      }
    }
    if (transports.some((value) => value.failed)) {
      cleanupFailures.push(new Error("NATIVE_AUDIT_READER_TRANSPORT"));
    }
    if (originalReadOnly !== undefined) {
      try {
        assert.ok(originalIdentity);
        await input.owner.query({
          text: "SELECT set_config('default_transaction_read_only',$1,false),set_config('max_parallel_workers_per_gather',$2,false)",
          values: [originalReadOnly, String(originalIdentity.parallel_workers)],
        });
        const restored = await identity(input.owner);
        assert.deepEqual(restored, originalIdentity, "NATIVE_AUDIT_OWNER_RESTORE_UNCONFIRMED");
        const rows = (
          await input.owner.query(
            "SELECT count(*)::integer AS clients FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()",
          )
        ).rows;
        assert.deepEqual(rows, [{ clients: 0 }], "NATIVE_AUDIT_READER_CLOSE_UNCONFIRMED");
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
  }

  if (cleanupFailures.length === 0) {
    auditOwners.delete(input.owner);
  }

  if (cleanupFailures.length > 0) {
    const reasons =
      outcome.status === "rejected" ? [outcome.reason, ...cleanupFailures] : cleanupFailures;
    throw new AggregateError(reasons, "NATIVE_AUDIT_CLEANUP_UNCONFIRMED", { cause: reasons[0] });
  }
  if (outcome.status === "rejected") {
    throw outcome.reason;
  }
  return outcome.value;
}
