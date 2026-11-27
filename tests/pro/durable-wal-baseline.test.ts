import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { Client, type QueryResult } from "pg";
import { z } from "zod";
import { systemClock } from "../../src/execution/infrastructure/resources.ts";
import { connectionConfig, guardProfile, qualificationSet } from "./profiles.mjs";

const durationMs = 120_000;
const ratePerSecond = 240;
const laneCount = 3;
const payloadBytes = 2048;
const classificationBoundMs = 200;
const maximumOffered = (durationMs * ratePerSecond) / 1000;
const lsnSchema = z.string().regex(/^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/u);
const receiptSchema = z.array(z.strictObject({ lsn: lsnSchema })).length(1);
const walBytesSchema = z
  .array(
    z.strictObject({
      bytes: z
        .string()
        .regex(/^[0-9]{1,20}$/u)
        .nullable(),
    }),
  )
  .length(1);
const identitySchema = z.strictObject({
  database: z.literal("pqe_pro_control"),
  serverId: z.literal("113b240a-970f-4fdb-b25f-7930f09d2111"),
  systemIdentifier: z.literal("7704308661081337894"),
  role: z.literal("pqe_pro_owner"),
  version: z.literal(170011),
  tls: z.literal(true),
  fsync: z.literal("on"),
  fullPageWrites: z.literal("on"),
  synchronousCommit: z.literal("on"),
  syncMethod: z.literal("fdatasync"),
  walInitZero: z.literal("on"),
  walRecycle: z.literal("on"),
  commitDelay: z.literal("0"),
  commitSiblings: z.literal("5"),
  pid: z.number().int().positive(),
  backendStartedAt: z.string().min(1).max(64),
});
const identityQuery = `SELECT current_database() AS database,
  (SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS "serverId",
  (SELECT system_identifier::text FROM pg_control_system()) AS "systemIdentifier",
  current_user AS role,current_setting('server_version_num')::integer AS version,
  (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS tls,
  current_setting('fsync') AS fsync,current_setting('full_page_writes') AS "fullPageWrites",
  current_setting('synchronous_commit') AS "synchronousCommit",
  current_setting('wal_sync_method') AS "syncMethod",
  current_setting('wal_init_zero') AS "walInitZero",current_setting('wal_recycle') AS "walRecycle",
  current_setting('commit_delay') AS "commitDelay",current_setting('commit_siblings') AS "commitSiblings",
  pg_backend_pid() AS pid,
  (SELECT backend_start::text FROM pg_stat_activity WHERE pid=pg_backend_pid()) AS "backendStartedAt"`;

interface Sample {
  readonly index: number;
  readonly lane: number;
  readonly lagMs: number;
  readonly elapsedMs: number;
  readonly outcome: "acknowledged" | "error";
  readonly lsn: string | null;
  readonly sqlState: string | null;
}

function rows(result: QueryResult<Record<string, unknown>>) {
  assert.equal(result.command, "SELECT");
  assert.equal(result.rowCount, 1);

  return result.rows;
}

function sqlState(error: unknown): string | null {
  if (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    /^[0-9A-Z]{5}$/u.test(error.code)
  ) {
    return error.code;
  }

  return null;
}

async function waitUntil(target: number): Promise<void> {
  const remainingMs = target - performance.now();

  if (remainingMs > 0) {
    await new Promise<void>((resolve) => systemClock.schedule(resolve, remainingMs));
  }
}

void test(
  "rc11: isolated transactional WAL acknowledgements at the retained nominal write rate",
  { timeout: 180_000 },
  async () => {
    assert.equal(qualificationSet, "candidate-20261104-rc11");
    const directory = process.env.PQE_EVIDENCE_DIR;
    assert.ok(directory);
    const manifest = await guardProfile("control");
    const prefix = `pqe.pro.wal.${randomUUID()}`;
    const config = await connectionConfig("control", "pqe_pro_owner");
    const observer = new Client({
      ...config,
      application_name: `${prefix}.o`,
      connectionTimeoutMillis: 1000,
      statement_timeout: 1000,
      query_timeout: 1500,
    });
    const clients = Array.from(
      { length: laneCount },
      (_, lane) =>
        new Client({
          ...config,
          application_name: `${prefix}.${lane}`,
          connectionTimeoutMillis: 1000,
          statement_timeout: 250,
          query_timeout: 1500,
        }),
    );
    const identities: z.infer<typeof identitySchema>[] = [];
    const samples: Sample[] = [];
    const pending: (Promise<void> | undefined)[] = Array.from({ length: laneCount });
    const lastLsns: (string | undefined)[] = Array.from({ length: laneCount });
    let dropped = 0;
    let stopped = false;
    let offered = 0;
    let actualActiveMs = 0;
    let initialLsn: string | null = null;

    try {
      await observer.connect();
      const otherClients = await observer.query<Record<string, unknown>>(
        `SELECT count(*)::integer AS count FROM pg_stat_activity
       WHERE backend_type='client backend' AND datname=current_database() AND pid<>pg_backend_pid()`,
      );
      assert.deepEqual(rows(otherClients), [{ count: 0 }]);

      for (const client of clients) {
        await client.connect();
        const identity = await client.query<Record<string, unknown>>(identityQuery);
        const validated = z.array(identitySchema).length(1).parse(rows(identity));
        const value = validated[0];
        assert.ok(value);
        identities.push(value);
      }

      assert.equal(new Set(identities.map((identity) => identity.pid)).size, laneCount);
      const payload = "x".repeat(payloadBytes);
      const emit = async (client: Client, label: string): Promise<string> => {
        // Transactional logical messages have no table redo; synchronous commit still flushes WAL.
        const result = await client.query<Record<string, unknown>>({
          name: "pqe_durable_wal_baseline_v1",
          text: "SELECT pg_logical_emit_message(true,$1::text,$2::text)::text AS lsn",
          values: [label, payload],
        });
        const parsed = receiptSchema.parse(rows(result));
        const receipt = parsed[0];
        assert.ok(receipt);

        return receipt.lsn;
      };

      for (const [lane, client] of clients.entries()) {
        await emit(client, `${prefix}.warmup.${lane}`);
      }

      const positionResult = await observer.query<Record<string, unknown>>(
        "SELECT pg_current_wal_insert_lsn()::text AS lsn",
      );
      const positions = receiptSchema.parse(rows(positionResult));
      const initial = positions[0];
      assert.ok(initial);
      initialLsn = initial.lsn;

      const started = performance.now();

      for (let index = 0; index < maximumOffered && !stopped; index++) {
        const target = started + (index * 1000) / ratePerSecond;
        await waitUntil(target);

        if (performance.now() >= started + durationMs) {
          break;
        }

        offered++;
        const lane = index % laneCount;

        if (pending[lane]) {
          dropped++;

          continue;
        }

        const client = clients[lane];
        assert.ok(client);
        const dispatched = performance.now();
        const lagMs = dispatched - target;
        const work = emit(client, `${prefix}.${index}`)
          .then(
            (lsn) => {
              lastLsns[lane] = lsn;
              samples.push({
                index,
                lane,
                lagMs,
                elapsedMs: performance.now() - dispatched,
                outcome: "acknowledged",
                lsn,
                sqlState: null,
              });
            },
            (error: unknown) => {
              stopped = true;
              samples.push({
                index,
                lane,
                lagMs,
                elapsedMs: performance.now() - dispatched,
                outcome: "error",
                lsn: null,
                sqlState: sqlState(error),
              });
            },
          )
          .finally(() => {
            pending[lane] = undefined;
          });
        pending[lane] = work;
      }

      if (!stopped) {
        await waitUntil(started + durationMs);
      }

      actualActiveMs = performance.now() - started;
      await Promise.all(pending.filter((work) => work !== undefined));
    } finally {
      // Join original writes before closing clients; a logical timer never establishes settlement.
      await Promise.all(pending.filter((work) => work !== undefined));
      const closed = await Promise.allSettled(clients.map((client) => client.end()));

      try {
        const absent = await observer.query<Record<string, unknown>>(
          `SELECT count(*)::integer AS count FROM pg_stat_activity
         WHERE backend_type='client backend' AND datname=current_database()
           AND application_name=ANY($1::text[])`,
          [clients.map((_, lane) => `${prefix}.${lane}`)],
        );
        const writerAbsenceConfirmed = z
          .array(z.strictObject({ count: z.literal(0) }))
          .length(1)
          .safeParse(rows(absent)).success;
        const emitted = lastLsns.filter((lsn) => lsn !== undefined);
        const flush = await observer.query<Record<string, unknown>>(
          `SELECT bool_and(pg_current_wal_flush_lsn()>=emitted.lsn::pg_lsn) AS flushed
           FROM unnest($1::text[]) AS emitted(lsn)`,
          [emitted],
        );
        const allAcknowledgedFlushed = z
          .array(z.strictObject({ flushed: z.literal(true) }))
          .length(1)
          .safeParse(rows(flush)).success;

        const acknowledged = samples.filter((sample) => sample.outcome === "acknowledged");
        const sorted = acknowledged.map((sample) => sample.elapsedMs).sort((a, b) => a - b);
        const aboveBound = acknowledged.filter(
          (sample) => sample.elapsedMs > classificationBoundMs,
        );
        const errors = samples.filter((sample) => sample.outcome === "error");
        const measurementValid = actualActiveMs >= durationMs && errors.length === 0;
        let hypothesisReproduced: boolean | null = null;

        if (aboveBound.length > 0) {
          hypothesisReproduced = true;
        } else if (measurementValid) {
          hypothesisReproduced = false;
        }

        const walSizeResult = await observer.query<Record<string, unknown>>(
          "SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(),$1::pg_lsn)::text AS bytes",
          [initialLsn],
        );
        const walSizes = walBytesSchema.parse(rows(walSizeResult));
        const walBytes = walSizes[0];
        assert.ok(walBytes);

        const summary = {
          version: 1,
          scope:
            "Engine-independent durable WAL/TLS baseline; never application performance, RC or soak certification",
          serverId: manifest.id,
          identities,
          durationMs,
          actualActiveMs,
          ratePerSecond,
          laneCount,
          payloadBytes,
          classificationBoundMs,
          maximumOffered,
          offered,
          dropped,
          notOfferedBeforeCutoff: maximumOffered - offered,
          serverWalBytes: walBytes.bytes,
          acknowledged: acknowledged.length,
          errors: errors.length,
          latencyMs: {
            p50: sorted[Math.floor(sorted.length * 0.5)] ?? null,
            p95: sorted[Math.floor(sorted.length * 0.95)] ?? null,
            p99: sorted[Math.floor(sorted.length * 0.99)] ?? null,
            maximum: sorted.at(-1) ?? null,
          },
          aboveBound,
          measurementValid,
          hypothesisReproduced,
          writerAbsenceConfirmed,
          allAcknowledgedFlushed,
          clientCloseFailures: closed.filter((result) => result.status === "rejected").length,
        };
        await writeFile(
          join(directory, "durable-wal-baseline.json"),
          JSON.stringify({ summary, samples }, null, 2) + "\n",
          { flag: "wx", mode: 0o600 },
        );

        assert.equal(samples.length + dropped, offered);
        assert.equal(errors.length, 0);
        assert.ok(writerAbsenceConfirmed);
        assert.ok(allAcknowledgedFlushed);
        assert.ok(closed.every((result) => result.status === "fulfilled"));
      } finally {
        await observer.end();
      }
    }
  },
);
