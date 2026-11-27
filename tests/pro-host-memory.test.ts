import assert from "node:assert/strict";
import test from "node:test";
import {
  hostMemorySnapshotSchema,
  parseMacHostMemory,
  readMacHostMemory,
  type HostMemorySnapshot,
} from "./pro/host-memory-snapshot.ts";
import {
  hostMemoryPolicySchema,
  qualificationHostMemoryPolicy,
  waitForHostMemoryReadiness,
} from "./pro/host-memory-readiness.ts";

const pressure = "System-wide memory free percentage: 50%\n";
const statistics =
  "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nSwapins: 100.\nSwapouts: 200.\n";
const policy = hostMemoryPolicySchema.parse({
  ...qualificationHostMemoryPolicy,
  sampleIntervalMs: 10,
  maximumWaitMs: 100,
});

function snapshot(overrides: Partial<HostMemorySnapshot> = {}): HostMemorySnapshot {
  return hostMemorySnapshotSchema.parse({
    totalMemoryBytes: 16 * 1024 ** 3,
    freePercent: 50,
    pageSizeBytes: 16384,
    swapIns: "100",
    swapOuts: "200",
    ...overrides,
  });
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {
    throw new Error("DEFERRED_NOT_INITIALIZED");
  };
  const promise = new Promise<T>((done) => {
    resolve = done;
  });

  return { promise, resolve };
}

class Samples {
  time = 0;
  reads = 0;
  values: readonly unknown[];
  constructor(values: readonly unknown[] = []) {
    this.values = values;
  }
  clock = { now: (): number => this.time };
  reader = async (): Promise<unknown> => {
    const value = this.values[this.reads] ?? snapshot();
    this.reads += 1;
    if (value instanceof Error) {
      throw value;
    }
    return value;
  };
  sleep = async (milliseconds: number): Promise<void> => {
    this.time += milliseconds;
  };
  run(options: Partial<Parameters<typeof waitForHostMemoryReadiness>[0]> = {}) {
    return waitForHostMemoryReadiness({
      policy,
      clock: this.clock,
      reader: this.reader,
      sleep: this.sleep,
      ...options,
    });
  }
}

void test("Mac memory parsing preserves exact uint64 counters and rejects unknown snapshot keys", () => {
  const parsed = parseMacHostMemory(
    pressure,
    statistics.replace("100.", "18446744073709551615."),
    16 * 1024 ** 3,
  );
  assert.equal(parsed.swapIns, "18446744073709551615");
  assert.equal(parsed.freePercent, 50);
  assert.ok(Object.isFrozen(parsed));
  assert.equal(
    hostMemorySnapshotSchema.safeParse({ ...parsed, credential: "private" }).success,
    false,
  );
});

for (const [name, badPressure, badStatistics] of [
  ["missing percentage", "", statistics],
  ["duplicate percentage", pressure + pressure, statistics],
  [
    "malformed duplicate percentage",
    pressure + "System-wide memory free percentage: bad\n",
    statistics,
  ],
  ["percentage above range", pressure.replace("50%", "101%"), statistics],
  ["duplicate counter", pressure, statistics + "Swapins: 1.\n"],
  ["malformed duplicate counter", pressure, statistics + "Swapins: invalid\n"],
  ["missing counter", pressure, statistics.replace("Swapouts: 200.\n", "")],
  ["noncanonical counter", pressure, statistics.replace("100.", "0100.")],
  ["uint64 overflow", pressure, statistics.replace("100.", "18446744073709551616.")],
  ["invalid page geometry", pressure, statistics.replace("16384", "12345")],
  ["oversized output", pressure, statistics + "x".repeat(16384)],
] as const) {
  void test(`Mac memory parsing rejects ${name}`, () => {
    assert.throws(() => parseMacHostMemory(badPressure, badStatistics, 16 * 1024 ** 3));
  });
}

void test("Mac snapshot observes both original commands after one fails", async () => {
  const release = deferred<string>();
  const bothStarted = deferred<undefined>();
  const commands: string[] = [];
  let finished = false;
  const pending = readMacHostMemory(
    { timeoutMs: 1000 },
    {
      platform: "darwin",
      command: async (command) => {
        commands.push(command);
        if (command === "/usr/bin/memory_pressure") {
          throw new Error("untrusted command failure");
        }
        bothStarted.resolve(undefined);
        return release.promise;
      },
    },
  ).finally(() => {
    finished = true;
  });
  const rejected = assert.rejects(pending, /HOST_MEMORY_SNAPSHOT_UNAVAILABLE/u);
  await bothStarted.promise;
  assert.equal(finished, false);
  release.resolve(statistics);
  await rejected;
  assert.deepEqual(commands, ["/usr/bin/memory_pressure", "/usr/bin/vm_stat"]);
});

void test("Mac snapshot bounds command options and refuses unsupported, aborted or invalid reads before I/O", async () => {
  let calls = 0;
  const command = async (path: string, options: { timeoutMs: number }): Promise<string> => {
    calls += 1;
    assert.equal(options.timeoutMs, 200);
    return path === "/usr/bin/memory_pressure" ? pressure : statistics;
  };
  assert.deepEqual(
    await readMacHostMemory(
      { timeoutMs: 200 },
      {
        platform: "darwin",
        totalMemory: () => 16 * 1024 ** 3,
        command,
      },
    ),
    snapshot(),
  );
  assert.equal(calls, 2);
  await assert.rejects(readMacHostMemory({ timeoutMs: 200 }, { platform: "linux", command }));
  await assert.rejects(readMacHostMemory({ timeoutMs: 1001 }, { platform: "darwin", command }));
  await assert.rejects(
    readMacHostMemory(
      { timeoutMs: 200, signal: AbortSignal.abort() },
      {
        platform: "darwin",
        command,
      },
    ),
  );
  assert.equal(calls, 2);
});

void test("qualification policy freezes the original host eligibility and reports three complete quiet intervals", async () => {
  assert.deepEqual(qualificationHostMemoryPolicy, {
    minimumAvailableBytes: 4 * 1024 ** 3,
    maximumPagingBytesPerSecond: 5 * 1024 ** 2,
    sampleIntervalMs: 5000,
    requiredQuietIntervals: 3,
    maximumWaitMs: 60000,
  });
  const samples = new Samples();
  const result = await samples.run();
  assert.equal(result.status, "ready");
  assert.equal(result.elapsedMs, 30);
  assert.equal(result.totalSamples, 4);
  assert.deepEqual(
    result.observations.map((value) => value.quietIntervals),
    [0, 1, 2, 3],
  );
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.policy));
  assert.ok(Object.isFrozen(result.observations));
  assert.ok(result.observations.every(Object.isFrozen));
});

void test("low memory requires a fresh baseline and complete stability after recovery", async () => {
  const samples = new Samples([snapshot(), snapshot(), snapshot({ freePercent: 10 }), snapshot()]);
  const result = await samples.run();
  assert.equal(result.status, "ready");
  assert.equal(result.elapsedMs, 60);
  assert.deepEqual(
    result.observations.map((value) => value.reason),
    ["baseline", "stable", "memory_pressure", "baseline", "stable", "stable", "stable"],
  );
});

void test("combined swap-in and swap-out bytes reset stability without rounding unsafe counters", async () => {
  const base = 18446744073709550000n;
  const samples = new Samples([
    snapshot({ swapIns: base.toString(), swapOuts: base.toString() }),
    ...Array.from({ length: 4 }, () =>
      snapshot({ swapIns: (base + 2n).toString(), swapOuts: (base + 2n).toString() }),
    ),
  ]);
  const result = await samples.run();
  assert.equal(result.status, "ready");
  assert.equal(result.elapsedMs, 40);
  assert.equal(result.observations[1]?.reason, "paging");
  assert.equal(result.observations[1]?.pagingBytes, "65536");
});

for (const [name, changed] of [
  ["counter reset", snapshot({ swapIns: "1" })],
  ["page geometry change", snapshot({ pageSizeBytes: 4096 })],
] as const) {
  void test(`host readiness establishes a new baseline after ${name}`, async () => {
    const samples = new Samples([snapshot(), snapshot(), changed, changed, changed, changed]);
    const result = await samples.run();
    assert.equal(result.status, "ready");
    assert.equal(result.elapsedMs, 50);
    assert.equal(result.observations[2]?.reason, "counter_reset");
    assert.equal(result.observations[2]?.quietIntervals, 0);
  });
}

void test("unavailable snapshots clear stability and never serialize command failure contents", async () => {
  const samples = new Samples([snapshot(), snapshot(), new Error("SECRET_VALUE"), snapshot()]);
  const result = await samples.run();
  assert.equal(result.status, "ready");
  assert.equal(result.elapsedMs, 60);
  assert.equal(result.observations[2]?.reason, "unavailable");
  assert.equal(JSON.stringify(result).includes("SECRET_VALUE"), false);
});

void test("sustained pressure expires with a bounded report and no late readiness", async () => {
  const samples = new Samples(Array.from({ length: 30 }, () => snapshot({ freePercent: 1 })));
  const result = await samples.run({
    policy: { ...policy, sampleIntervalMs: 1, maximumWaitMs: 30 },
  });
  assert.equal(result.status, "not_ready");
  assert.equal(result.reason, "deadline");
  assert.equal(result.elapsedMs, 30);
  assert.equal(result.totalSamples, 30);
  assert.equal(result.observations.length, 16);
});

void test("a late original snapshot remains observed and cannot complete a quiet streak", async () => {
  const samples = new Samples();
  const original = deferred<HostMemorySnapshot>();
  const started = deferred<undefined>();
  let finished = false;
  const pending = samples
    .run({
      reader: async () => {
        if (samples.reads === 3) {
          started.resolve(undefined);
          return original.promise;
        }
        return samples.reader();
      },
    })
    .finally(() => {
      finished = true;
    });
  await started.promise;
  samples.time = 100;
  assert.equal(finished, false);
  original.resolve(snapshot());
  const result = await pending;
  assert.equal(result.status, "not_ready");
  assert.equal(result.reason, "deadline");
  assert.equal(result.observations.at(-1)?.reason, "late");
});

void test("host readiness abort owns an outstanding snapshot and does not start more reads", async () => {
  const samples = new Samples();
  const abort = new AbortController();
  const original = deferred<HostMemorySnapshot>();
  const started = deferred<undefined>();
  let finished = false;
  const pending = samples
    .run({
      signal: abort.signal,
      reader: async () => {
        started.resolve(undefined);
        return original.promise;
      },
    })
    .finally(() => {
      finished = true;
    });
  await started.promise;
  abort.abort();
  assert.equal(finished, false);
  original.resolve(snapshot());
  assert.equal((await pending).status, "aborted");
  assert.equal(samples.reads, 0);
  assert.equal((await samples.run({ signal: abort.signal })).status, "aborted");
  assert.equal(samples.reads, 0);
});

void test("sleep abort and unavailable timer fail closed without extra command reads", async () => {
  const samples = new Samples();
  const abort = new AbortController();
  const aborted = await samples.run({
    signal: abort.signal,
    sleep: async () => {
      abort.abort();
    },
  });
  assert.equal(aborted.status, "aborted");
  assert.equal(samples.reads, 1);
  const failed = await new Samples().run({
    sleep: async () => {
      throw new Error("private timer failure");
    },
  });
  assert.equal(failed.reason, "observer_unavailable");
});

void test("invalid policy and invalid or frozen clocks grant no host readiness", async () => {
  const samples = new Samples();
  await assert.rejects(samples.run({ policy: { ...policy, maximumWaitMs: 10 } }));
  assert.equal(samples.reads, 0);
  assert.equal((await samples.run({ clock: { now: () => NaN } })).reason, "clock_invalid");
  assert.equal(samples.reads, 0);
  assert.equal((await samples.run({ sleep: async () => undefined })).reason, "clock_invalid");
  let value = 2;
  assert.equal((await samples.run({ clock: { now: () => value-- } })).reason, "clock_invalid");
});
