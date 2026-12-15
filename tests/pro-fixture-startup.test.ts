import assert from "node:assert/strict";
import test from "node:test";
import { applicationFixture } from "./pro/application-fixture.ts";
import { verifiedControlRelayGateway } from "./pro/control-fault-relay.ts";
import {
  attemptFixtureReleases,
  FixtureStartupCleanupError,
  withFixtureStartup,
  type FixtureReleaseStage,
} from "./pro/fixture-startup.ts";

const applicationStages = [
  "provider_close",
  "postgres_probe_close",
  "source_probe_close",
  "coordination_close",
  "agent_close",
  "admin_close",
] satisfies readonly FixtureReleaseStage[];

void test("the component control relay binds only to the runner's default Docker bridge gateway", () => {
  const gateway = "172.17.0.1";
  const bridge = {
    Name: "bridge",
    Driver: "bridge",
    Options: { "com.docker.network.bridge.name": "docker0" },
    IPAM: { Config: [{ Gateway: gateway }] },
  };
  assert.equal(verifiedControlRelayGateway([bridge], [gateway]), gateway);
  for (const raw of [
    [],
    [bridge, bridge],
    [{ ...bridge, Name: "other" }],
    [{ ...bridge, Driver: "host" }],
    [{ ...bridge, Options: { "com.docker.network.bridge.name": "eth0" } }],
    [{ ...bridge, IPAM: { Config: [{ Gateway: gateway }, { Gateway: "10.0.0.1" }] } }],
  ]) {
    assert.throws(() => verifiedControlRelayGateway(raw, [gateway]));
  }
  for (const local of [[], ["172.17.0.2"]]) {
    assert.throws(() => verifiedControlRelayGateway([bridge], local));
  }
  for (const address of ["0.0.0.0", "127.0.0.1", "192.0.2.1", "172.32.0.1", "10.0.0.256"]) {
    const invalid = { ...bridge, IPAM: { Config: [{ Gateway: address }] } };
    assert.throws(() => verifiedControlRelayGateway([invalid], [address]));
  }
});

void test("owned controller bridge rejects noncompiled and fault-relay compositions before acquiring resources", async () => {
  for (const options of [
    { controllerTransport: "owned_bridge" },
    { controllerTransport: "owned_bridge", compiledControl: false },
    { controllerTransport: "owned_bridge", compiledControl: true, controlFaults: true },
  ] as const) {
    await assert.rejects(
      applicationFixture("pg17", options),
      /^Error: OWNED_CONTROLLER_BRIDGE_REQUIRES_UNINTERRUPTED_COMPILED_CONTROL$/u,
    );
  }
});

void test("factory rejection at every acquisition boundary releases only acquired resources in reverse order", async () => {
  for (let boundary = 0; boundary <= applicationStages.length; boundary++) {
    const cause = new Error(`STARTUP_PHASE_${boundary}_REJECTED`);
    const released: FixtureReleaseStage[] = [];
    const active = new Set<FixtureReleaseStage>();
    await assert.rejects(
      withFixtureStartup(async (startup) => {
        for (const [index, stage] of applicationStages.entries()) {
          if (index === boundary) {
            throw cause;
          }
          active.add(stage);
          startup.defer(stage, () => {
            released.push(stage);
            active.delete(stage);
          });
          await Promise.resolve();
        }
        throw cause;
      }),
      (error: unknown) => error === cause,
    );
    assert.deepEqual(released, applicationStages.slice(0, boundary).reverse());
    assert.equal(active.size, 0);
  }
});

void test("a constructed admin client is closed even when its connect promise rejects", async () => {
  const failure = new Error("ADMIN_CONNECT_REJECTED");
  const events: string[] = [];
  await assert.rejects(
    withFixtureStartup(async (startup) => {
      events.push("client_constructed");
      startup.defer("admin_close", () => {
        events.push("client_ended");
      });
      events.push("connect_started");
      await Promise.reject(failure);
    }),
    (error: unknown) => error === failure,
  );
  assert.deepEqual(events, ["client_constructed", "connect_started", "client_ended"]);
});

void test("successful ownership transfer performs no startup cleanup and shares one pending normal release", async () => {
  let finish: (() => void) | undefined;
  const latch = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let releases = 0;
  let settled = false;
  const fixture = await withFixtureStartup(async (startup) => {
    const close = startup.defer("admin_close", async () => {
      releases++;
      await latch;
      settled = true;
    });
    return { close };
  });
  assert.equal(releases, 0);
  const first = fixture.close();
  const second = fixture.close();
  assert.equal(first, second);
  await Promise.resolve();
  assert.equal(releases, 1);
  assert.equal(settled, false);
  assert.ok(finish);
  finish();
  await Promise.all([first, second]);
  assert.equal(settled, true);
  assert.equal(fixture.close(), first);
  assert.equal(releases, 1);
});

void test("release rejection stays cached rather than retrying an uncertain operation", async () => {
  const failure = new Error("FENCE_UNCONFIRMED");
  let releases = 0;
  const fixture = await withFixtureStartup(async (startup) => ({
    close: startup.defer("provider_close", () => {
      releases++;
      throw failure;
    }),
  }));
  const first = fixture.close();
  const observed = assert.rejects(first, (error: unknown) => error === failure);
  const second = fixture.close();
  assert.equal(second, first);
  await observed;
  await assert.rejects(fixture.close(), (error: unknown) => error === failure);
  assert.equal(releases, 1);
});

void test("mixed startup cleanup failures preserve the original cause and attempt every remaining resource", async () => {
  const cause = new Error("SOURCE_CONFIGURATION_REJECTED");
  const fenceFailure = new Error("FENCING_UNCONFIRMED");
  const adminFailure = new Error("ADMIN_END_REJECTED");
  const events: FixtureReleaseStage[] = [];
  let caught: unknown;
  try {
    await withFixtureStartup(async (startup) => {
      for (const stage of applicationStages) {
        startup.defer(stage, () => {
          events.push(stage);
          if (stage === "coordination_close") {
            throw fenceFailure;
          }
          if (stage === "admin_close") {
            throw adminFailure;
          }
        });
      }
      throw cause;
    });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof FixtureStartupCleanupError);
  assert.equal(caught.cause, cause);
  assert.deepEqual(events, [...applicationStages].reverse());
  assert.deepEqual(
    caught.cleanupFailures.map((failure) => [failure.stage, failure.error]),
    [
      ["admin_close", adminFailure],
      ["coordination_close", fenceFailure],
    ],
  );
});

void test("provider launch rejection still closes local handles after a fence rejection without a successful receipt", async () => {
  const cause = new Error("PROVIDER_READINESS_REJECTED");
  const fenceFailure = new Error("TRUSTED_FENCE_UNCONFIRMED");
  const events: string[] = [];
  const receipts = new Map<string, string>();
  async function failedFence(): Promise<string> {
    throw fenceFailure;
  }
  let closing: Promise<void> | undefined;
  const providerOwner = await withFixtureStartup(async (startup) => {
    const closeAdmin = startup.defer("admin_close", () => {
      events.push("admin_end");
    });
    const closeAgent = startup.defer("agent_close", () => {
      events.push("agent_destroy");
    });
    return {
      async launch() {
        throw cause;
      },
      close() {
        return (closing ??= (async () => {
          const failures = await attemptFixtureReleases([
            { stage: "agent_close", release: closeAgent },
            {
              stage: "provider_fencing",
              async release() {
                events.push("trusted_fence");
                const proof = await failedFence();
                receipts.set("provider-generation", proof);
              },
            },
            { stage: "admin_close", release: closeAdmin },
          ]);
          if (failures.length) {
            throw new FixtureStartupCleanupError(cause, failures);
          }
        })());
      },
    };
  });
  await assert.rejects(
    withFixtureStartup(async (startup) => {
      startup.defer("provider_close", () => providerOwner.close());
      await providerOwner.launch();
    }),
    (error: unknown) => error instanceof FixtureStartupCleanupError && error.cause === cause,
  );
  assert.deepEqual(events, ["agent_destroy", "trusted_fence", "admin_end"]);
  assert.equal(receipts.size, 0);
  await assert.rejects(providerOwner.close());
  assert.deepEqual(events, ["agent_destroy", "trusted_fence", "admin_end"]);
});

void test("normal cleanup attempts every stage despite both synchronous and asynchronous failures", async () => {
  const first = new Error("AGENT_CLOSE_REJECTED");
  const second = new Error("FENCE_REJECTED");
  const events: string[] = [];
  const failures = await attemptFixtureReleases([
    {
      stage: "agent_close",
      release() {
        events.push("agent");
        throw first;
      },
    },
    {
      stage: "provider_fencing",
      async release() {
        events.push("fence");
        await Promise.reject(second);
      },
    },
    {
      stage: "admin_close",
      release() {
        events.push("admin");
      },
    },
  ]);
  assert.deepEqual(events, ["agent", "fence", "admin"]);
  assert.deepEqual(
    failures.map((failure) => failure.error),
    [first, second],
  );
});
