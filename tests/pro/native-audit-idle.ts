import assert from "node:assert/strict";

/** Pinned pg 8.23.1 port: ReadyForQuery I and empty queues prove a new implicit query cycle. */
export function assertNativeAuditIdle(client: unknown): void {
  assert.ok(typeof client === "object" && client !== null, "NATIVE_AUDIT_CLIENT_REQUIRED");
  assert.ok(Reflect.get(client, "pipeline") === false, "NATIVE_AUDIT_PIPELINE_UNQUALIFIED");
  assert.ok(Reflect.get(client, "readyForQuery") === true, "NATIVE_AUDIT_CLIENT_NOT_READY");
  assert.ok(Reflect.get(client, "_txStatus") === "I", "NATIVE_AUDIT_TRANSACTION_NOT_IDLE");
  assert.ok(Reflect.get(client, "_activeQuery") === null, "NATIVE_AUDIT_CLIENT_BUSY");

  for (const name of ["_queryQueue", "_sentQueryQueue"]) {
    const queue: unknown = Reflect.get(client, name);
    assert.ok(Array.isArray(queue) && queue.length === 0, "NATIVE_AUDIT_QUERY_QUEUE_NOT_EMPTY");
  }
}
