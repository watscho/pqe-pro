import assert from "node:assert/strict";
import test from "node:test";
import { controlFixture } from "../pro/control-fixture.ts";

void test("control CPU experiment refuses component artifacts before opening infrastructure", async () => {
  for (const cpuExperiment of ["single_threaded_v8", "background_v8"]) {
    await assert.rejects(
      controlFixture("a".repeat(64), undefined, { servers: [], cpuExperiment }),
      /CPU_EXPERIMENT_REQUIRES_PRODUCTION_CONTROL_IMAGE/u,
    );
  }
});

void test("control CPU experiment refuses arbitrary flags before opening infrastructure", async () => {
  await assert.rejects(
    controlFixture("a".repeat(64), undefined, {
      servers: [],
      artifact: {
        production: true,
        artifactHash: "a".repeat(64),
        image: "sha256:" + "b".repeat(64),
      },
      cpuExperiment: "--arbitrary-private-input",
    }),
    /CPU_EXPERIMENT_REQUIRES_PRODUCTION_CONTROL_IMAGE/u,
  );
});
