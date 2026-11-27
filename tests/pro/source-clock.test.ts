import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { connectionConfig, guardProfile } from "./profiles.mjs";
import { sourceActivity } from "./performance/source-activity.ts";

for (const profile of ["pg17", "pg18"] as const) {
  void test(
    profile + ": causal source snapshot remains strict during transaction transitions",
    { timeout: 15000 },
    async () => {
      await guardProfile(profile);
      const generation = randomUUID();
      const observer = new Client({
        ...(await connectionConfig(profile, "pqe_pro_owner")),
        application_name: "pqe.pro.clock-observer",
        connectionTimeoutMillis: 1000,
        statement_timeout: 1000,
        query_timeout: 1500,
      });
      const reader = new Client({
        ...(await connectionConfig(profile)),
        application_name: "pqe.pro." + generation,
        connectionTimeoutMillis: 1000,
        statement_timeout: 1000,
        query_timeout: 1500,
      });

      try {
        await observer.connect();
        await reader.connect();
        const initial = await sourceActivity(observer, [generation]);
        assert.equal(initial.length, 1);
        let samples = 0;
        const transitions = async () => {
          for (let index = 0; index < 256; index++) {
            await reader.query("BEGIN READ ONLY");
            try {
              await reader.query("SELECT 1");
            } finally {
              await reader.query("ROLLBACK");
            }
          }
        };
        const observations = async () => {
          for (let index = 0; index < 256; index++) {
            const rows = await sourceActivity(observer, [generation]);

            assert.equal(rows.length, 1);
            samples++;
          }
        };
        const outcomes = await Promise.allSettled([transitions(), observations()]);

        for (const outcome of outcomes) {
          if (outcome.status === "rejected") {
            throw outcome.reason;
          }
        }

        assert.equal(samples, 256);
        await reader.end();
        assert.deepEqual(await sourceActivity(observer, [generation], true), []);
      } finally {
        const closed = await Promise.allSettled([reader.end(), observer.end()]);

        assert.ok(closed.every((value) => value.status === "fulfilled"));
      }
    },
  );
}
