import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { driverVersion, observedVersions, renderVersions } from "../scripts/observed-versions.mjs";

void test("the driver version comes from the installed package, not a literal", async () => {
  const installed = JSON.parse(await readFile("node_modules/pg/package.json", "utf8")) as {
    version: string;
  };
  assert.equal(await driverVersion(), `pg ${installed.version}`);
  const versions = await observedVersions("17.6");
  assert.equal(versions.postgres, "17.6");
  assert.equal(versions.node, process.version);
  assert.equal((await observedVersions(undefined)).postgres, null);
});

void test("the report renders recorded versions and marks missing ones as not recorded", () => {
  assert.equal(
    renderVersions({ postgres: "18.1", driver: "pg 9.0.0", node: "v24.13.0", os: "darwin/arm64" }),
    "PostgreSQL 18.1, driver pg 9.0.0, Node v24.13.0 on darwin/arm64",
  );
  assert.equal(
    renderVersions(undefined),
    "PostgreSQL not recorded, driver not recorded, Node not recorded on not recorded",
  );
  assert.equal(
    renderVersions({ postgres: "<script>", driver: 7 }),
    "PostgreSQL not recorded, driver not recorded, Node not recorded on not recorded",
  );
});
