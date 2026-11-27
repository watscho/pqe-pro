import assert from "node:assert/strict";
import type { Client } from "pg";
import { z } from "zod";
import {
  assertFingerprintQuiescenceCensus,
  fingerprintQuiescenceFactsSql,
  quiescenceFactsSchema,
} from "./control-v6-bootstrap-state.mjs";
import { nativeAuditReaderObservation, type NativeAuditReaders } from "./native-audit-readers.ts";

// Each connection retains one parsed plan; every execution still reads current server facts.
const nativeAuditCensus = Object.freeze({
  name: "pqe_native_audit_census_v1",
  text: fingerprintQuiescenceFactsSql(true),
});

const counter = z.number().int().nonnegative().max(2147483647);
const observationSchema = z.strictObject({
  ...quiescenceFactsSchema.shape,
  registered_clients: counter,
  verified_clients: counter,
  audit_pid: z.number().int().positive().max(2147483647),
  audit_context: z.literal(true),
  execution_generations: counter,
  execution_operations: counter,
  provider_generations: counter,
  provider_operations: counter,
});

export function assertNativeAuditQuiescenceObservation(
  rawRows: unknown,
  expectedPid: number,
): void {
  const rows = z.array(observationSchema).length(1).parse(rawRows);
  const row = rows[0];
  assert.ok(row);
  const {
    registered_clients,
    verified_clients,
    audit_pid,
    audit_context,
    execution_generations,
    execution_operations,
    provider_generations,
    provider_operations,
    ...rawFacts
  } = row;
  const facts = quiescenceFactsSchema.parse(rawFacts);

  assert.equal(registered_clients, 3, "NATIVE_AUDIT_READER_COUNT");
  assert.equal(verified_clients, 3, "NATIVE_AUDIT_READER_IDENTITY_LOST");
  assert.equal(audit_pid, expectedPid, "NATIVE_AUDIT_CURRENT_CLIENT_CHANGED");
  assert.equal(audit_context, true, "NATIVE_AUDIT_CONTEXT_CHANGED");
  assertFingerprintQuiescenceCensus(facts);
  assert.equal(facts.generations, true, "CONTROL_V6_QUIESCENT_CONTROL_SCHEMA_MISSING");
  assert.equal(facts.operations, true, "CONTROL_V6_QUIESCENT_CONTROL_SCHEMA_MISSING");
  assert.equal(execution_generations, 0, "CONTROL_V6_EXISTING_OWNERSHIP_NOT_QUIESCENT");
  assert.equal(execution_operations, 0, "CONTROL_V6_EXISTING_OWNERSHIP_NOT_QUIESCENT");
  assert.equal(provider_generations, 0, "CONTROL_V6_EXISTING_PROVIDER_OWNERSHIP_NOT_QUIESCENT");
  assert.equal(provider_operations, 0, "CONTROL_V6_EXISTING_PROVIDER_OWNERSHIP_NOT_QUIESCENT");
}

/** Fresh absence proof excludes only the exact live read-only readers of this guarded audit. */
export async function nativeAuditQuiescence(
  scope: NativeAuditReaders,
  client: Client,
  verifyOwnership: () => Promise<void>,
): Promise<void> {
  await verifyOwnership();
  const before = nativeAuditReaderObservation(scope, client);
  // The pinned idle protocol port proves the preceding transaction ended. PostgreSQL
  // collects this statement's activity snapshot afresh; no prior statistics cache survives.

  const result = await client.query({
    ...nativeAuditCensus,
    values: [
      before.identities.map((value) => value.pid),
      before.identities.map((value) => value.started_us),
      before.identities.map((value) => value.application_name),
      before.owner.pid,
      before.owner.role,
      before.owner.database,
      before.owner.server_id,
    ],
  });
  assert.equal(result.command, "SELECT");
  assert.equal(result.rowCount, 1);
  assertNativeAuditQuiescenceObservation(result.rows, before.current.pid);

  // All materialization remains FETCH512 per serial client, at most three batches total.
  // Apply the frozen reference process bounds to this audit operator as well.
  const memory = process.memoryUsage();
  assert.ok(memory.rss <= 768 * 1024 * 1024, "NATIVE_AUDIT_RSS_BOUND");
  assert.ok(memory.heapUsed <= 384 * 1024 * 1024, "NATIVE_AUDIT_HEAP_BOUND");
  nativeAuditReaderObservation(scope, client);
  await verifyOwnership();
}
