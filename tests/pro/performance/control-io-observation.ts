import assert from "node:assert/strict";
import type { Client } from "pg";
import { z } from "zod";
import { snapshot } from "../../../src/execution/domain/query-model.ts";
import { controlActivitySchema, providerApplicationPattern } from "./controller-failure.ts";

export const controlActivityQueryText = `SELECT pid,application_name AS application,usename AS role,state,
  wait_event_type AS "waitType",wait_event AS "waitEvent",
  (extract(epoch FROM (clock_timestamp()-query_start))*1000)::double precision AS "queryAgeMs",
  (extract(epoch FROM (clock_timestamp()-xact_start))*1000)::double precision AS "transactionAgeMs",
  pg_blocking_pids(pid) AS blockers,
  CASE
    WHEN query LIKE 'WITH write_credentials AS MATERIALIZED (%' THEN 'write_pair'
    WHEN query LIKE 'SELECT * FROM pqe_control.operation_begin_v6%'
      OR query LIKE 'SELECT * FROM pqe_control.operation_begin_v7%'
      OR query LIKE 'SELECT * FROM pqe_control.operation_begin_v8%' THEN 'begin'
    WHEN query LIKE 'SELECT * FROM pqe_control.operation_begin_registered_v1%'
      OR query LIKE 'SELECT * FROM pqe_control.operation_begin_registered_v2%' THEN 'begin_registered'
    WHEN query LIKE 'SELECT * FROM pqe_control.operation_acquired_v6%'
      OR query LIKE 'SELECT * FROM pqe_control.operation_acquired_v7%'
      OR query LIKE 'SELECT * FROM pqe_control.operation_acquired_v8%' THEN 'acquired'
    WHEN query LIKE 'SELECT * FROM pqe_control.operation_settle_v6%'
      OR query LIKE 'SELECT * FROM pqe_control.operation_settle_v7%'
      OR query LIKE 'SELECT * FROM pqe_control.operation_settle_v8%' THEN 'settle'
    WHEN query LIKE 'SELECT * FROM pqe_control.outcome_lookup_v1%'
      OR query LIKE 'SELECT * FROM pqe_control.outcome_lookup_v2%' THEN 'lookup'
    WHEN query LIKE 'SELECT locked FROM pqe_control.command_lock_v1%' THEN 'command_lock'
    WHEN query LIKE 'BEGIN%' THEN 'transaction_begin'
    WHEN query='COMMIT' THEN 'commit'
    WHEN query='ROLLBACK' THEN 'rollback'
    WHEN query LIKE 'SELECT state FROM pqe_control.generations%' THEN 'lookup_generation'
    WHEN query LIKE 'SELECT command_hash,outcome FROM pqe_control.outcomes%' THEN 'lookup_outcome'
    WHEN query LIKE 'SELECT owner::text,epoch::text,lease_until%'
      OR query LIKE 'SELECT singleton FROM pqe_control.authority%' THEN 'authority_lock'
    WHEN query LIKE 'UPDATE pqe_control.authority SET lease_until%' THEN 'renew'
    WHEN query LIKE 'WITH owner AS MATERIALIZED (%'
      AND query LIKE '%INSERT INTO pqe_control.provider_operations%' THEN 'provider_begin'
    WHEN query LIKE 'WITH owner AS MATERIALIZED (%'
      AND query LIKE '%UPDATE pqe_control.provider_operations%' THEN 'provider_finish'
    WHEN query LIKE 'SELECT provider_id::text,owner_epoch::text,owner_generation::text,owner_runtime,owner_container,stored_operations,%'
      AND query LIKE '%FROM pqe_control.provider_identity WHERE singleton FOR UPDATE%' THEN 'provider_fence'
    ELSE 'other'
  END AS operation
  FROM pg_stat_activity
  WHERE backend_type='client backend' AND datname=current_database()
    AND ((application_name='pqe.pro.control'
      AND usename IN('pqe_control_writer_1','pqe_control_writer_2','pqe_control_writer_3'))
      OR (application_name ~ '${providerApplicationPattern}'
        AND usename IN('pqe_provider_writer_1','pqe_provider_writer_2','pqe_provider_writer_3')))
  ORDER BY pid LIMIT 13`;

const counter = z.string().regex(/^(?:0|[1-9][0-9]{0,29})$/u);
const milliseconds = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER);
const instant = z.iso.datetime({ offset: true });
const lsn = z.string().regex(/^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/u);

export const controlIoObservationSchema = z.strictObject({
  identity: z.strictObject({
    serverId: z.uuid(),
    versionNum: z.number().int().min(170000).max(179999),
    postmasterStartedAt: instant,
  }),
  activity: controlActivitySchema.refine(
    (rows) => new Set(rows.map((row) => row.pid)).size === rows.length,
    "Duplicate control backend identity",
  ),
  position: z.strictObject({
    insertLsn: lsn,
    writeLsn: lsn,
    flushLsn: lsn,
    walFile: z.string().regex(/^[0-9A-F]{24}$/u),
    segmentBytes: z.literal("16777216"),
  }),
  wal: z.strictObject({
    records: counter,
    fullPageImages: counter,
    bytes: counter,
    buffersFull: counter,
    writes: counter,
    syncs: counter,
    writeTimeMs: milliseconds,
    syncTimeMs: milliseconds,
    statsReset: instant.nullable(),
  }),
  checkpoint: z.strictObject({
    timed: counter,
    requested: counter,
    buffersWritten: counter,
    writeTimeMs: milliseconds,
    syncTimeMs: milliseconds,
    statsReset: instant.nullable(),
  }),
  clientRelation: z.strictObject({
    timingEnabled: z.literal(true),
    reads: counter,
    writes: counter,
    extends: counter,
    evictions: counter,
    readTimeMs: milliseconds,
    writeTimeMs: milliseconds,
    extendTimeMs: milliseconds,
    statsReset: instant.nullable(),
  }),
});
export type ControlIoObservation = z.infer<typeof controlIoObservationSchema>;

export const controlIoFrameSchema = z.strictObject({
  type: z.literal("control_io_observation"),
  sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  recordedAtUnixMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  elapsedMs: milliseconds,
  observation: controlIoObservationSchema,
});
export type ControlIoFrame = z.infer<typeof controlIoFrameSchema>;

export const controlIoObservationQueryName = "pqe_control_io_observation_v3";

// This connection-local plan caches SQL planning only; every execution reads fresh server facts.
const controlIoQuery = Object.freeze({
  name: controlIoObservationQueryName,
  text: `WITH activity AS MATERIALIZED (${controlActivityQueryText})
    SELECT jsonb_build_object(
      'identity', jsonb_build_object(
        'serverId',(SELECT server_id::text FROM pqe_meta.identity WHERE singleton),
        'versionNum',current_setting('server_version_num')::integer,
        'postmasterStartedAt',pg_postmaster_start_time()),
      'activity',coalesce((SELECT jsonb_agg(to_jsonb(a) ORDER BY pid) FROM activity a),'[]'::jsonb),
      'position',jsonb_build_object(
        'insertLsn',pg_current_wal_insert_lsn()::text,
        'writeLsn',pg_current_wal_lsn()::text,
        'flushLsn',pg_current_wal_flush_lsn()::text,
        'walFile',pg_walfile_name(pg_current_wal_insert_lsn()),
        'segmentBytes',pg_size_bytes(current_setting('wal_segment_size'))::text),
      'wal',jsonb_build_object(
        'records',w.wal_records::text,'fullPageImages',w.wal_fpi::text,
        'bytes',w.wal_bytes::text,'buffersFull',w.wal_buffers_full::text,
        'writes',w.wal_write::text,'syncs',w.wal_sync::text,
        'writeTimeMs',w.wal_write_time,'syncTimeMs',w.wal_sync_time,'statsReset',w.stats_reset),
      'checkpoint',jsonb_build_object(
        'timed',c.num_timed::text,'requested',c.num_requested::text,
        'buffersWritten',c.buffers_written::text,'writeTimeMs',c.write_time,
        'syncTimeMs',c.sync_time,'statsReset',c.stats_reset),
      'clientRelation',jsonb_build_object(
        'timingEnabled',current_setting('track_io_timing')::boolean,
        'reads',r.reads::text,'writes',r.writes::text,'extends',r.extends::text,
        'evictions',r.evictions::text,'readTimeMs',r.read_time,
        'writeTimeMs',r.write_time,'extendTimeMs',r.extend_time,'statsReset',r.stats_reset)
    ) AS observation FROM pg_stat_wal w CROSS JOIN pg_stat_checkpointer c
      CROSS JOIN pg_stat_io r
    WHERE r.backend_type='client backend' AND r.object='relation' AND r.context='normal'`,
});

/** Reuse the existing bounded observer; no result is published before whole-snapshot validation. */
export async function observeControlIo(input: {
  readonly client: Pick<Client, "query">;
  readonly expectedServerId: string;
  readonly sequence: number;
  readonly append: (record: ControlIoFrame) => Promise<void>;
  readonly now?: () => number;
}) {
  z.uuid().parse(input.expectedServerId);
  controlIoFrameSchema.shape.sequence.parse(input.sequence);
  const now = input.now ?? (() => performance.now());
  const started = now();
  const result = await input.client.query<Record<string, unknown>>(controlIoQuery);

  assert.equal(result.command, "SELECT", "CONTROL_IO_QUERY_COMMAND");
  assert.equal(result.rowCount, 1, "CONTROL_IO_QUERY_CARDINALITY");
  const rows = z
    .array(z.strictObject({ observation: controlIoObservationSchema }))
    .length(1)
    .parse(result.rows);
  const row = rows[0];
  assert.ok(row);
  assert.equal(
    row.observation.identity.serverId,
    input.expectedServerId,
    "CONTROL_IO_SERVER_CHANGED",
  );

  // Statistics may lag and volatile LSN functions can advance independently within this SELECT.
  // Reset/start markers and raw positions remain explicit; no ownership inference is made here.
  const record = snapshot(
    controlIoFrameSchema,
    {
      type: "control_io_observation",
      sequence: input.sequence,
      recordedAtUnixMs: Date.now(),
      elapsedMs: now() - started,
      observation: row.observation,
    },
    16384,
  );

  await input.append(record);
  return record.observation.activity;
}
