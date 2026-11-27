import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { TLSSocket } from "node:tls";
import { Client } from "pg";
import { connectionConfig, guardProfile } from "./profiles.mjs";
import { fetchFingerprintWindow } from "./native-fingerprint-window.mjs";

for (const profileName of ["control", "pg18"] as const) {
  void test(
    `native fingerprint window preserves pg protocol, bounded rows and rollback on ${profileName}`,
    { timeout: 30000 },
    async (context) => {
      const profile = await guardProfile(profileName);
      const client = new Client({
        ...(await connectionConfig(profileName, "pqe_pro_owner")),
        application_name: "pqe.pro.fingerprint-protocol",
        statement_timeout: 1000,
        query_timeout: 1500,
        connectionTimeoutMillis: 2000,
      });
      const failures: unknown[] = [];
      client.on("error", (error: Error) => {
        failures.push(error);
      });
      context.after(async () => {
        await client.end();
      });
      await client.connect();
      const connection: unknown = Reflect.get(client, "connection");
      assert.ok(typeof connection === "object" && connection !== null);
      const stream: unknown = Reflect.get(connection, "stream");
      assert.ok(stream instanceof TLSSocket && stream.authorized);
      const identity = await client.query<{ id: string }>(
        "SELECT server_id::text AS id FROM pqe_meta.identity WHERE singleton",
      );
      assert.equal(identity.rows[0]?.id, profile.id);

      for (const count of [0, 1, 511, 512, 513, 1024]) {
        await client.query("BEGIN READ ONLY");
        const cursor = `pqe_fp_${randomUUID().replaceAll("-", "")}`;
        let observed = 0;
        const result = await fetchFingerprintWindow(
          client,
          {
            cursor,
            text: `DECLARE "${cursor}" NO SCROLL CURSOR FOR SELECT repeat('a',64) AS row_hash,json_build_array(n::text) AS cursor_key,format('(%s,%s)',(n-1)/100,(n-1)%100+1) AS tuple_id FROM generate_series(1,$1::int) n ORDER BY n`,
            values: [count],
            expectedRows: count,
          },
          (batch: readonly unknown[]) => {
            assert.ok(batch.length > 0 && batch.length <= 512);
            observed += batch.length;
          },
        );
        assert.deepEqual(result, { rows: count, rollbackConfirmed: true });
        assert.equal(observed, count);
        assert.equal(client.getTransactionStatus(), "I");
      }

      await client.query("BEGIN READ ONLY");
      const cursor = `pqe_fp_${randomUUID().replaceAll("-", "")}`;
      let consumed = 0;
      await assert.rejects(
        fetchFingerprintWindow(
          client,
          {
            cursor,
            text: `DECLARE "${cursor}" NO SCROLL CURSOR FOR SELECT CASE WHEN n=$2::int THEN (1/(n-$2::int))::text ELSE repeat('a',64) END AS row_hash,json_build_array(n::text) AS cursor_key,format('(0,%s)',n) AS tuple_id FROM generate_series(1,$1::int) n ORDER BY n`,
            values: [513, 513],
            expectedRows: 513,
          },
          (batch: readonly unknown[]) => {
            consumed += batch.length;
          },
        ),
        (error: unknown) =>
          typeof error === "object" && error !== null && "code" in error && error.code === "22012",
      );
      // The error skips queued commands up to Sync; only the subsequent actual rollback settles it.
      await client.query("ROLLBACK");
      assert.equal(client.getTransactionStatus(), "I");
      assert.ok(consumed <= 512);

      await client.query("BEGIN READ ONLY");
      const sinkCursor = `pqe_fp_${randomUUID().replaceAll("-", "")}`;
      const sinkError = new Error("NATIVE_FINGERPRINT_SINK_REJECTED");
      await assert.rejects(
        fetchFingerprintWindow(
          client,
          {
            cursor: sinkCursor,
            text: `DECLARE "${sinkCursor}" NO SCROLL CURSOR FOR SELECT repeat('a',64) AS row_hash,json_build_array(n::text) AS cursor_key,format('(0,%s)',n) AS tuple_id FROM generate_series(1,$1::int) n`,
            values: [513],
            expectedRows: 513,
          },
          () => {
            throw sinkError;
          },
        ),
        (error: unknown) => error === sinkError,
      );
      assert.equal(client.getTransactionStatus(), "I");
      assert.deepEqual(failures, []);
    },
  );
}
