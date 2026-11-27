import { executeQualificationFile as execute } from "../../scripts/qualification/docker-host.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "pg";
import { z } from "zod";
import { applicationFixture } from "./application-fixture.ts";
import { connectionConfig, guardProfile, qualificationSet } from "./profiles.mjs";
import { workerStartupLogEvidence } from "./worker-startup-evidence.ts";
import { connectionTimingSchema, type ConnectionTiming } from "./connection-timing-schema.ts";
import { sourceNeighbors } from "./connection-network-observation.ts";

const retainedGeneration = "ef3f1c38-abd1-4f27-aa0b-5686926cb559";
type FixtureOwner = Awaited<ReturnType<typeof applicationFixture>>;
const rowSchema = z.strictObject({
  kind: z.enum(["generation", "operation", "allocation"]),
  key: z.string().max(256),
  xmin: z.string().regex(/^[0-9]+$/u),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});

void test(
  "rc7: bounded cold production startups observe connection stages and neighbor reuse without changing old debt",
  { timeout: 60000 },
  async () => {
    assert.equal(qualificationSet, "candidate-20261029-rc7");
    const guarded = await guardProfile("control");
    assert.equal(guarded.id, "24dc324b-e641-4987-94a5-f220604f3967");
    const source = await guardProfile("pg17");
    assert.equal(source.id, "b057b18b-12c4-4628-b5a5-f52eea8019ac");
    const observer = new Client({
      ...(await connectionConfig("control", "pqe_pro_owner")),
      connectionTimeoutMillis: 2000,
      statement_timeout: 1000,
      query_timeout: 1500,
    });
    await observer.connect();
    let fixture: FixtureOwner | undefined;
    let before: z.infer<typeof rowSchema>[] | undefined;
    let primaryFailure: unknown;
    let cleanupFailure: unknown;
    const timings: ConnectionTiming[] = [];
    let attempts = 0;
    const iterations: {
      generation: string;
      retired: boolean;
      priorNeighborPresent: boolean;
      priorNeighborComplete: boolean | null;
      priorNeighborMacMatches: boolean | null;
    }[] = [];

    async function retainedRows() {
      const rows = await observer.query({
        text: `SELECT 'generation' AS kind,id::text AS key,xmin::text,encode(sha256(convert_to(row_to_json(g)::text,'UTF8')),'hex') AS sha256 FROM pqe_control.generations g WHERE id=$1
        UNION ALL SELECT 'operation',operation_id,xmin::text,encode(sha256(convert_to(row_to_json(o)::text,'UTF8')),'hex') FROM pqe_control.operations o WHERE generation=$1
        UNION ALL SELECT 'allocation',server_id::text,xmin::text,encode(sha256(convert_to(row_to_json(a)::text,'UTF8')),'hex') FROM pqe_control.allocations a WHERE generation=$1 ORDER BY kind,key`,
        values: [retainedGeneration],
      });
      return z.array(rowSchema).length(4).parse(rows.rows);
    }

    try {
      before = await retainedRows();
      fixture = await applicationFixture("pg17", {
        compiledControl: true,
        controllerTransport: "owned_bridge",
        qualificationDiagnostics: true,
        connectionTiming: true,
      });
      for (let index = 0; index < 8; index++) {
        const arp = await execute("docker", ["exec", source.containerId, "cat", "/proc/net/arp"], {
          timeout: 2000,
          maxBuffer: 16384,
        });
        const neighbors = sourceNeighbors(arp.stdout);
        attempts++;
        const worker: Awaited<ReturnType<FixtureOwner["launch"]>> = await fixture.launch();
        const output = await execute("docker", ["logs", worker.binding.containerId], {
          timeout: 2000,
          maxBuffer: 16384,
        });
        const observed =
          workerStartupLogEvidence(output.stdout + output.stderr).connectionTimings ?? [];
        assert.equal(observed.length, 1);
        assert.equal(observed[0]?.outcome, "ready");
        timings.push(...observed);

        const inspected: unknown = JSON.parse(
          (await execute("docker", ["inspect", worker.binding.containerId])).stdout,
        );
        const networks = z
          .array(
            z.object({
              Id: z.literal(worker.binding.containerId),
              NetworkSettings: z.object({
                Networks: z.record(
                  z.string(),
                  z.object({
                    IPAddress: z.ipv4(),
                    MacAddress: z.string().regex(/^[a-f0-9]{2}(?::[a-f0-9]{2}){5}$/u),
                  }),
                ),
              }),
            }),
          )
          .length(1)
          .parse(inspected)[0]?.NetworkSettings.Networks;
        assert.ok(networks);
        const endpoint = Object.values(networks)[0];
        assert.ok(endpoint);
        const prior = neighbors.find((entry) => entry.ip === endpoint.IPAddress);
        const record = {
          generation: worker.binding.generation,
          retired: false,
          priorNeighborPresent: prior !== undefined,
          priorNeighborComplete: prior?.complete ?? null,
          priorNeighborMacMatches: prior?.complete ? prior.mac === endpoint.MacAddress : null,
        };
        iterations.push(record);
        await fixture.retire(worker);
        record.retired = true;
        assert.deepEqual(await retainedRows(), before);
      }
    } catch (error) {
      primaryFailure = error;
    }

    try {
      await fixture?.close();
    } catch (error) {
      cleanupFailure = error;
    }

    try {
      assert.deepEqual(await retainedRows(), before);
      const directory = process.env.PQE_EVIDENCE_DIR;
      assert.ok(directory);
      if (primaryFailure !== undefined) {
        const paths = (await readdir(directory)).filter((path) =>
          /^worker-startup-.*\.json$/u.test(path),
        );
        assert.ok(paths.length <= 8);
        for (const path of paths) {
          const witness: unknown = JSON.parse(await readFile(join(directory, path), "utf8"));
          const parsed = z
            .object({
              logs: z
                .object({
                  genericStartupFailure: z.boolean(),
                  connectionTimings: z.array(connectionTimingSchema).max(1).optional(),
                })
                .nullable(),
            })
            .parse(witness);
          if (parsed.logs?.genericStartupFailure) {
            timings.push(...(parsed.logs.connectionTimings ?? []));
          }
        }
      }
      await writeFile(
        join(directory, "connection-timing-result.json"),
        JSON.stringify(
          {
            diagnosticOnly: true,
            controllerTransport: "owned_bridge",
            source: "Unchanged production image plus explicit test-only private observer preload",
            attempts,
            maximumAttempts: 8,
            connectionTimeoutMs: 250,
            sourceTaskDeadlineMs: 1500,
            retainedGeneration,
            retainedRows: before,
            retainedRowsPreserved: true,
            primaryFailed: primaryFailure !== undefined,
            cleanupFailed: cleanupFailure !== undefined,
            iterations,
            timings,
            scope:
              "Connection-stage diagnostic only; never performance or soak acceptance. A ready trace does not establish the earlier failure cause.",
          },
          null,
          2,
        ) + "\n",
        { flag: "wx", mode: 0o600 },
      );
    } finally {
      await observer.end();
    }

    if (primaryFailure !== undefined || cleanupFailure !== undefined) {
      throw new AggregateError(
        [primaryFailure, cleanupFailure].filter((error) => error !== undefined),
        "STARTUP_CONNECTION_DIAGNOSTIC_FAILED",
      );
    }
  },
);
