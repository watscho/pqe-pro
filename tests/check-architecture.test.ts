import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

async function check(files: Readonly<Record<string, string>>) {
  const root = await mkdtemp(join(tmpdir(), "pqe-architecture-"));
  const source = join(root, "src");
  try {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(join(source, path, ".."), { recursive: true });
      await writeFile(join(source, path), text);
    }
    return await execute(process.execPath, ["scripts/check-architecture.mjs", source], {
      timeout: 30000,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

void test("telemetry may not import infrastructure, Node or reference code", async () => {
  for (const text of [
    'import { x } from "../execution/infrastructure/clock.ts";\n',
    'import { readFile } from "node:fs/promises";\n',
    'import { x } from "../catalog/domain/authorization.ts";\n',
  ]) {
    await assert.rejects(check({ "telemetry/metric.ts": text }), /Outward telemetry dependency/u);
  }
  await check({
    "telemetry/metric.ts": 'import type { X } from "../execution/application/ports.ts";\n',
  });
});

void test("shared application may not import an execution or telemetry module", async () => {
  for (const text of [
    'import { x } from "../../execution/domain/query-model.ts";\n',
    'import { x } from "../../telemetry/bounded.ts";\n',
  ]) {
    await assert.rejects(
      check({ "shared/application/helper.ts": text }),
      /Shared application depends on a context/u,
    );
  }
});

void test("shared code may import other shared code and packages, but no context", async () => {
  for (const context of [
    "execution/domain/query-model.ts",
    "telemetry/metrics.ts",
    "catalog/domain/public-model.ts",
    "provider/domain/ledger.ts",
    "protocol/contract.ts",
    "reference/runtime.ts",
  ]) {
    await assert.rejects(
      check({ "shared/infrastructure/helper.ts": `import { x } from "../../${context}";\n` }),
      /Shared infrastructure depends on a context/u,
      context,
    );
    await assert.rejects(
      check({ "shared/application/helper.ts": `import type { X } from "../../${context}";\n` }),
      /Shared application depends on a context/u,
      context,
    );
  }
  await check({
    "shared/infrastructure/helper.ts":
      'import { createHash } from "node:crypto";\nimport * as z from "zod";\nimport { x } from "../application/bounded-json.ts";\nimport { y } from "./other.ts";\n',
  });
});

void test("a consumer reaches the engine only through its domain and application code", async () => {
  for (const [file, text] of [
    [
      "catalog/infrastructure/registered-sql.ts",
      'import type { SqlVariant } from "../../execution/infrastructure/postgres/source.ts";\n',
    ],
    [
      "work-items/infrastructure/sql.ts",
      'export { x } from "../../execution/presentation/node/query-server.ts";\n',
    ],
    ["catalog/domain/model.ts", 'import { x } from "../../work-items/domain/model.ts";\n'],
    [
      "work-items/infrastructure/sql.ts",
      'const x = await import("../../catalog/domain/public-model.ts");\n',
    ],
  ] as const) {
    await assert.rejects(
      check({ [file]: text }),
      /Consumer depends on an adapter or another consumer/u,
      text,
    );
  }
  await check({
    "catalog/infrastructure/registered-sql.ts":
      'import type { SqlVariant } from "../../execution/application/sql-variant.ts";\nimport { exactIds } from "../../execution/domain/query-model.ts";\n',
    "work-items/infrastructure/sql.ts":
      'import type { SqlVariant } from "../../execution/application/sql-variant.ts";\n',
  });
});

void test("production code cannot import delivery support from the test tree", async () => {
  await assert.rejects(
    check({
      "reference/server.ts": 'export {createDeliveryEngine} from "../../tests/delivery/engine.ts";',
    }),
    /Production dependency on test code/u,
  );
});
