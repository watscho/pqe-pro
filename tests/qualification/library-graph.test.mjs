import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertNoLabModules, labModules } from "../../scripts/library-graph.mjs";

const root = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const absolute = (path) => join(root, path);

/** Retired paths must stay absent even when they are unreachable from exports. */
const retired = [
  "src/catalog/domain/model.ts",
  "src/server/main.ts",
  "src/server/app.ts",
  "src/server/body.ts",
  "src/server/writer.ts",
  "src/server/catalog-runtime.ts",
  "src/server/lifecycle.ts",
  "src/server/simulator.ts",
  "src/web/client.ts",
  "src/web/main.ts",
  "src/protocol/catalog.ts",
  "src/protocol/reducer.ts",
  "src/protocol/lab.ts",
  "src/execution/application/session.ts",
  "src/execution/application/event-channel.ts",
  "src/execution/domain/publication.ts",
  "src/execution/domain/fleet.ts",
  "src/execution/infrastructure/resources.ts",
  "src/catalog/domain/lab-identities.ts",
  "src/catalog/application/ports.ts",
  "src/catalog/application/query-service.ts",
  "src/catalog/infrastructure/fixture-catalog.ts",
  "src/catalog/infrastructure/postgres-catalog.ts",
  "src/catalog/infrastructure/postgres-executor.ts",
  "src/catalog/infrastructure/postgres-cancel.ts",
  "src/catalog/infrastructure/postgres-config.ts",
  "src/catalog/infrastructure/local-postgres-target.ts",
  "src/catalog/infrastructure/local-postgres-fleet.ts",
  "src/catalog/infrastructure/local-fleet-ownership.ts",
  "src/catalog/infrastructure/http-delivery.ts",
];

/** Packaged or shared modules whose names resemble lab files and must stay buildable. */
const packaged = [
  "src/execution/application/ports.ts",
  "src/execution/application/bounded-event-channel.ts",
  "src/execution/application/execution-owner.ts",
  "src/execution/infrastructure/postgres/session-inventory.ts",
  "src/execution/infrastructure/postgres/source.ts",
  "src/execution/presentation/node/query-server.ts",
  "src/catalog/domain/authorization.ts",
  "src/catalog/domain/public-model.ts",
  "src/catalog/domain/registered-model.ts",
  "src/catalog/application/registered-query.ts",
  "src/catalog/infrastructure/registered-sql.ts",
  "src/catalog/infrastructure/delivery-codec.ts",
  "src/protocol/progressive.ts",
  "src/provider/application/ports.ts",
  "src/provider/presentation/node/server.ts",
  "src/telemetry/resources.ts",
];

test("retired modules stay absent and are refused from the library graph", () => {
  for (const path of retired) {
    assert.equal(existsSync(absolute(path)), false, path);
    assert.deepEqual(labModules([absolute(path)], root), [absolute(path)], path);
    assert.throws(
      () => assertNoLabModules([absolute(packaged[0]), absolute(path)], root),
      (error) =>
        error instanceof Error &&
        error.message === `LAB_OR_LEGACY_CODE_IN_PRODUCTION_GRAPH: ${absolute(path)}`,
    );
  }
});

test("the library guard also rejects integration support anywhere under tests", () => {
  for (const path of [
    "tests/delivery/engine.ts",
    "tests/postgres/reader.ts",
    "tests/fleet/journal.ts",
    "tests/delivery/browser/panels.ts",
  ]) {
    assert.ok(existsSync(absolute(path)));
    assert.throws(
      () => assertNoLabModules([absolute(path)], root),
      /LAB_OR_LEGACY_CODE_IN_PRODUCTION_GRAPH/u,
    );
  }
});

test("packaged and shared modules pass the guard", () => {
  for (const path of packaged) {
    assert.ok(existsSync(absolute(path)), `${path} exists`);
  }
  assert.deepEqual(labModules(packaged.map(absolute), root), []);
  assert.doesNotThrow(() => assertNoLabModules(packaged.map(absolute), root));
});

test("the current library graph contains no retired or test modules", () => {
  const ts = createRequire(join(root, "package.json"))("typescript");
  const file = ts.readConfigFile(join(root, "tsconfig.package.json"), ts.sys.readFile);
  assert.equal(file.error, undefined);
  const parsed = ts.parseJsonConfigFileContent(file.config, ts.sys, root);
  const program = ts.createProgram(parsed.fileNames, { ...parsed.options, noEmit: true });
  const owned = program
    .getSourceFiles()
    .map((source) => resolve(source.fileName))
    .filter((fileName) => fileName.startsWith(root + "/") && !fileName.includes("/node_modules/"));
  assert.ok(owned.includes(absolute("src/execution/application/ports.ts")));
  assert.deepEqual(labModules(owned, root), []);
});
