import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { GenericQueryEngine, QueryRegistry, defineQuery, referencePolicy } from "@pqe-pro/core";
import { defineContract, ProgressiveReducer } from "@pqe-pro/core/protocol";
import { systemClock, ndjsonEncoder } from "@pqe-pro/node";
import * as z from "zod";
import { withDatabase } from "./fixture.mjs";

// Run the exact TypeScript modules printed in the guides on Node 24.
async function extract(directory) {
  const files = ["items.ts", "database.ts", "titles.ts", "inventory.ts"];
  for (const path of ["../../website/guides.md", "../../packages/README.md"]) {
    const body = await readFile(new URL(path, import.meta.url), "utf8");
    for (const [, file, code] of body.matchAll(/^```ts\n\/\/ ([\w-]+\.ts)\n([\s\S]*?)^```/gm)) {
      if (files.includes(file)) {
        await writeFile(join(directory, file), code, { flag: "wx" });
      }
    }
  }
  return Promise.all(files.map((file) => import(pathToFileURL(join(directory, file)).href)));
}

// Single-process demonstration only. A real fleet needs durable shared authority.
function localAuthority(generation) {
  const open = new Set();
  return {
    healthy: () => true,
    async begin({ operationId }, sourceId) {
      assert.ok(!open.has(operationId));
      open.add(operationId);
      return { generation, operationId, sourceId };
    },
    async acquired(receipt) {
      assert.ok(open.has(receipt.operationId));
    },
    async settle(receipt, proof) {
      assert.equal(proof.state, "settled");
      assert.equal(proof.unknownRemoteOutcomes, 0);
      assert.ok(open.delete(receipt.operationId));
    },
    check() {
      assert.equal(open.size, 0);
    },
  };
}

function register(kind, modules, config, authority) {
  const [shared, pg, mysql, redis] = modules;
  if (kind === "postgres") {
    return { source: pg.database(config, authority), query: pg.query };
  }
  const isMysql = kind === "mysql";
  const source = isMysql ? mysql.titles(config) : redis.inventory(config);
  const contract = defineContract({
    id: "example." + kind + ".v1",
    input: z.strictObject({ size: z.literal(20) }),
    base: isMysql ? shared.row : z.strictObject({ id: z.string(), value: z.string().nullable() }),
    groups: {},
  });
  const query = defineQuery({
    contract,
    policy: referencePolicy,
    identityContext: z.strictObject({ role: z.literal("editor") }),
    authorizationOutput: z.strictObject({ board: z.string() }),
    authorizationSources: [],
    authorizationMaxBusinessCalls: 0,
    async authorize() {
      return { board: "main" };
    },
    pageSize: (input) => input.size,
    root: {
      source: source.id,
      timeoutMs: 700,
      maxBusinessCalls: 1,
      async load(_input, context) {
        const items = isMysql
          ? await mysql.load(context)
          : await context.call("inventory", { lookup: "stock", ids: ["1", "missing"] }, redis.rows);
        return { items, pageInfo: { hasNextPage: false, endCursor: null } };
      },
    },
    groups: {},
  });
  return { source, query };
}

async function readTenant(source, query, authority, tenantId, role) {
  const engine = new GenericQueryEngine({
    registry: new QueryRegistry([query]),
    sources: [source],
    authority,
    clock: systemClock,
    encoder: ndjsonEncoder(),
    telemetry: { emit() {} },
    identity: {
      sources: [],
      maxBusinessCalls: 0,
      async resolve() {
        return { tenantId, principalId: "demo", authScopeVersion: "1", context: { role } };
      },
    },
  });
  const requestId = randomUUID();
  const reducer = new ProgressiveReducer(query.contract, [], requestId);
  const handle = engine.execute({
    requestId,
    async readRequest() {
      return { protocolVersion: 1, query: query.id, input: { size: 20 }, defer: [] };
    },
  });
  try {
    for await (const { event } of handle.events) {
      reducer.accept(event);
    }
    reducer.end();
  } finally {
    handle.transportClosed();
    const cleanup = await handle.cleanupDone;
    engine.drain();
    assert.equal(cleanup.disposition, "released");
    assert.equal(cleanup.cancellationDebt, 0);
    assert.equal(cleanup.unknownRemoteOutcomes, 0);
    authority.check();
  }
  assert.equal((await handle.finished).status, "full");
  assert.equal(reducer.snapshot.completion.status, "full");
  return reducer.snapshot.initial.page.items;
}

async function run(kind, modules) {
  await withDatabase(kind, async (config) => {
    const authority = localAuthority(config.generation ?? randomUUID());
    const { source, query } = register(kind, modules, config, authority);
    try {
      await source.verify?.();
      for (const tenant of ["blue", "green"]) {
        const items = await readTenant(source, query, authority, tenant, "editor");
        assert.deepEqual(
          items,
          kind === "redis"
            ? [
                { id: "1", value: tenant === "blue" ? "0" : "8" },
                { id: "missing", value: null },
              ]
            : [{ id: "1", title: tenant }],
        );
        console.log(kind, tenant, JSON.stringify(items), "full / released");
      }
      if (kind === "postgres") {
        assert.deepEqual(await readTenant(source, query, authority, "blue", "viewer"), [
          { id: "2", title: "public" },
        ]);
        console.log("postgres viewer scope passed");
      }
      assert.equal(source.healthy(), true);
      assert.equal(source.snapshot().debt, 0);
    } finally {
      await source.close?.();
      authority.check();
    }
  });
}

const directory = await mkdtemp(join(import.meta.dirname, ".modules-"));
try {
  const modules = await extract(directory);
  const selected = process.argv.slice(2);
  for (const kind of selected.length ? selected : ["postgres", "mysql", "redis"]) {
    try {
      await run(kind, modules);
    } catch (error) {
      // Never include raw driver errors, command arguments or private configuration.
      const code =
        /^[A-Z_]{3,64}$/.test(error.message) ||
        error.message.startsWith("Docker ") ||
        error.message.startsWith("Container did not")
          ? error.message
          : error.name;
      console.error(
        kind,
        "failed:",
        code,
        error.stack
          ?.split("\n")
          .find((line) => line.includes("run.mjs:"))
          ?.trim() ?? "",
      );
      process.exitCode = 1;
    }
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
