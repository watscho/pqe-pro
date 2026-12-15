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

void test("production code cannot import delivery support from the test tree", async () => {
  await assert.rejects(
    check({
      "reference/server.ts": 'export {createDeliveryEngine} from "../../tests/delivery/engine.ts";',
    }),
    /Production dependency on test code/u,
  );
});
