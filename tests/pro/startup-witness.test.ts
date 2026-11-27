import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { Client } from "pg";
import { applicationFixture } from "./application-fixture.ts";
import { connectionConfig, qualificationSet } from "./profiles.mjs";

const retainedGeneration = "c433952d-4084-4be1-9888-5ed391bc0609";
const receiptSchema = z.strictObject({
  kind: z.enum(["generation", "operation", "allocation"]),
  key: z.string().max(256),
  xmin: z.string().regex(/^[0-9]+$/u),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});

void test("five bounded cold startups preserve the exact retained rc5 debt and positively retire only their own generation", async () => {
  assert.equal(qualificationSet, "candidate-20261029-rc5");
  const fixture = await applicationFixture("pg17", { compiledControl: true });
  let admin: Client | undefined;
  const iterations: { generation: string; startupMs: number; retired: boolean }[] = [];
  let stage = "baseline";
  let primaryFailure: unknown;
  let cleanupFailure: unknown;
  let baseline: z.infer<typeof receiptSchema>[] | undefined;

  async function retainedRows() {
    assert.ok(admin);
    const result = await admin.query({
      text: `SELECT 'generation' AS kind,id::text AS key,xmin::text,encode(sha256(convert_to(row_to_json(g)::text,'UTF8')),'hex') AS sha256 FROM pqe_control.generations g WHERE id=$1
        UNION ALL SELECT 'operation',operation_id,xmin::text,encode(sha256(convert_to(row_to_json(o)::text,'UTF8')),'hex') FROM pqe_control.operations o WHERE generation=$1
        UNION ALL SELECT 'allocation',server_id::text,xmin::text,encode(sha256(convert_to(row_to_json(a)::text,'UTF8')),'hex') FROM pqe_control.allocations a WHERE generation=$1 ORDER BY kind,key`,
      values: [retainedGeneration],
    });
    return z.array(receiptSchema).length(8).parse(result.rows);
  }

  try {
    admin = new Client(await connectionConfig("control", "pqe_pro_owner"));
    await admin.connect();
    baseline = await retainedRows();

    for (let index = 0; index < 5; index++) {
      stage = `startup-${index + 1}`;
      const startedAt = performance.now();
      const worker = await fixture.launch();
      const record = {
        generation: worker.binding.generation,
        startupMs: performance.now() - startedAt,
        retired: false,
      };
      iterations.push(record);
      assert.equal(await fixture.operationCount(worker.binding.generation), 8);

      stage = `retirement-${index + 1}`;
      await fixture.retire(worker);
      record.retired = true;
      const result = await fixture.admin.query<Record<string, unknown>>({
        text: "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE application_name=ANY($1::text[])",
        values: [
          [`pqe.pro.${worker.binding.generation}`, `pqe.probe.${worker.binding.generation}`],
        ],
      });
      assert.equal(result.rows[0]?.count, 0);
      assert.deepEqual(await retainedRows(), baseline);
    }
    stage = "complete";
  } catch (error) {
    primaryFailure = error;
  }

  try {
    await fixture.close();
    assert.deepEqual(await retainedRows(), baseline);
  } catch (error) {
    cleanupFailure = error;
  } finally {
    await admin?.end();
  }

  const directory = process.env.PQE_EVIDENCE_DIR;
  if (directory) {
    await writeFile(
      join(directory, "startup-witness.json"),
      JSON.stringify(
        {
          scope: "Bounded diagnostic only; not a clean-profile release or soak gate",
          retainedGeneration,
          retainedRows: baseline,
          iterations,
          stage,
          primaryFailed: primaryFailure !== undefined,
          cleanupFailed: cleanupFailure !== undefined,
          acceptedThresholdsChanged: false,
        },
        null,
        2,
      ) + "\n",
      { flag: "wx", mode: 0o600 },
    );
  }

  if (primaryFailure !== undefined || cleanupFailure !== undefined) {
    throw new AggregateError(
      [primaryFailure, cleanupFailure].filter((error) => error !== undefined),
      "STARTUP_WITNESS_DIAGNOSTIC_FAILED",
    );
  }
});
