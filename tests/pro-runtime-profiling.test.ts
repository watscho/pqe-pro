import assert from "node:assert/strict";
import test from "node:test";
import {
  controllerStartupLine,
  cpuProfilingFlags,
  profiledWorkerStartupOutput,
  profilingStartupLogBytes,
  resolveCpuProfiling,
  resolveControlCpuProfiling,
  controlCpuInspectorFlags,
} from "./pro/runtime-profiling.ts";
import { workerStartupLogEvidence } from "./pro/worker-startup-evidence.ts";

void test("coordinator attribution is opt-in only for the failed rc12 PG17 comparison", () => {
  const set = "candidate-20261112-m5-rc12";
  assert.equal(resolveControlCpuProfiling("comparison", "pg17", set, "1"), true);
  assert.deepEqual(controlCpuInspectorFlags, ["--inspect=127.0.0.1:9229"]);
  assert.ok(Object.isFrozen(controlCpuInspectorFlags));

  for (const mode of ["comparison", "control-witness", "soak", "stress", "skew", "smoke"]) {
    assert.equal(resolveControlCpuProfiling(mode, "pg17", set, undefined), false);
    if (mode !== "comparison") {
      assert.throws(() => resolveControlCpuProfiling(mode, "pg17", set, "1"));
    }
  }

  for (const value of ["0", "true", true, 1, null, {}, ["1"]]) {
    assert.throws(() => resolveControlCpuProfiling("comparison", "pg17", set, value));
  }

  assert.throws(() => resolveControlCpuProfiling("comparison", "pg18", set, "1"));
  assert.throws(() => resolveControlCpuProfiling("comparison", "pg17", "component", "1"));
});

void test("runtime profiling is disabled by default and rejected outside control diagnosis", () => {
  const modes = ["comparison", "stress", "skew", "soak", "smoke", "control-witness"];

  for (const mode of modes) {
    const flags = resolveCpuProfiling(mode, undefined);
    assert.deepEqual(flags, []);
    assert.ok(Object.isFrozen(flags));
    if (mode !== "control-witness") {
      assert.throws(() => resolveCpuProfiling(mode, "1"), /REQUIRES_CONTROL_WITNESS/u);
    }
  }

  for (const value of ["0", "true", true, 1, null, {}, ["1"]]) {
    assert.throws(() => resolveCpuProfiling("control-witness", value), /REQUIRES_CONTROL_WITNESS/u);
  }
});

void test("runtime profiling uses fixed immutable sampling and never logs source code", () => {
  const flags = resolveCpuProfiling("control-witness", "1");
  assert.equal(flags, cpuProfilingFlags);
  assert.ok(Object.isFrozen(flags));
  assert.ok(flags.includes("--prof-sampling-interval=5000"));
  assert.ok(flags.includes("--logfile=-"));
  assert.ok(flags.includes("--no-log-source-code"));
  assert.equal(
    flags.some((flag) => flag.includes("max-old-space") || flag.includes("expose-gc")),
    false,
  );
});

void test("profiled controller startup keeps exactly one framed JSON record", () => {
  const token = '{"role":"pqe-reference-control","authority":{"owner":"opaque","epoch":"1"}}';
  const log = "v8-version,13,0\ncode-creation,Builtin,0\n" + token + "\ntick,0x123,5000\n";

  assert.equal(controllerStartupLine(log, true), token);
  assert.equal(controllerStartupLine("earlier\n" + token + "\n", false), token);
  assert.throws(() => controllerStartupLine("tick,0x123,5000\n", true), /RECORD_INVALID/u);
  assert.throws(() => controllerStartupLine(token + "\n" + token, true), /RECORD_INVALID/u);
  assert.throws(() => controllerStartupLine("{" + "x".repeat(4096), true), /RECORD_INVALID/u);
  assert.throws(
    () => controllerStartupLine("x".repeat(profilingStartupLogBytes + 1), true),
    /LOG_BOUND/u,
  );
});

void test("profiled worker noise does not loosen existing structured startup bounds", () => {
  const failure = "REFERENCE_WORKER_STARTUP_REQUIRES_TRUSTED_OWNER_RECOVERY\n";
  const output = profiledWorkerStartupOutput("tick,0x123,5000\n".repeat(2000), failure);
  const evidence = workerStartupLogEvidence(output);

  assert.equal(evidence.genericStartupFailure, true);
  assert.equal(evidence.overLimit, false);
  assert.deepEqual(evidence.records, []);

  const oversized = profiledWorkerStartupOutput('{"untrusted":"' + "x".repeat(20000) + '"}\n', "");
  assert.equal(workerStartupLogEvidence(oversized).overLimit, true);
  assert.throws(
    () => profiledWorkerStartupOutput("x".repeat(profilingStartupLogBytes), "x"),
    /LOG_BOUND/u,
  );
});
