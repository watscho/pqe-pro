import assert from "node:assert/strict";
import test from "node:test";
import {
  ownedProviderWorkerEndpoint,
  resolveWorkerProviderTransport,
} from "../pro/provider-worker-endpoint.ts";

function fixture() {
  const binding = {
    generation: "00000000-0000-4000-8000-000000000001",
    runtimeId: "owned-daemon",
    containerId: "1".repeat(64),
    artifactHash: "2".repeat(64),
  };
  const artifact = {
    image: "sha256:" + "3".repeat(64),
    artifactHash: binding.artifactHash,
    production: true,
  };
  const raw = {
    Id: binding.containerId,
    Image: artifact.image,
    Config: {
      Labels: {
        "org.pqe.project": "progressive-query-engine",
        "org.pqe.role": "pro-worker",
        "org.pqe.generation": binding.generation,
        "org.pqe.artifact": binding.artifactHash,
      },
    },
    State: { Running: true },
    NetworkSettings: { Networks: { bridge: { IPAddress: "172.17.0.9" } } },
  };
  const endpoint = () => ownedProviderWorkerEndpoint(raw, binding, artifact, "owned-daemon");
  return { raw, binding, artifact, endpoint };
}

test("owned provider routing derives the fixed HTTPS port from an exact live binding", () => {
  const value = fixture();

  assert.equal(value.endpoint(), "https://172.17.0.9:4433");
  value.raw.NetworkSettings.Networks.bridge.IPAddress = "10.3.4.5";
  assert.equal(value.endpoint(), "https://10.3.4.5:4433");
});

for (const field of ["Id", "Image"]) {
  test(`owned provider routing rejects a foreign ${field}`, () => {
    const value = fixture();
    value.raw[field] = "foreign";

    assert.throws(value.endpoint);
  });
}

for (const field of ["project", "role", "generation", "artifact"]) {
  test(`owned provider routing rejects a foreign ${field} label`, () => {
    const value = fixture();
    value.raw.Config.Labels[`org.pqe.${field}`] = "foreign";

    assert.throws(value.endpoint);
  });
}

test("owned provider routing rejects another daemon or mismatched artifact binding", () => {
  const value = fixture();

  assert.throws(() =>
    ownedProviderWorkerEndpoint(value.raw, value.binding, value.artifact, "foreign-daemon"),
  );
  value.binding.artifactHash = "4".repeat(64);
  assert.throws(value.endpoint);
});

test("owned provider routing rejects stopped, missing and ambiguous bridge state", () => {
  const stopped = fixture();
  stopped.raw.State.Running = false;
  assert.throws(stopped.endpoint);

  const missing = fixture();
  delete missing.raw.NetworkSettings.Networks.bridge;
  assert.throws(missing.endpoint);

  const ambiguous = fixture();
  ambiguous.raw.NetworkSettings.Networks.other = { IPAddress: "172.18.0.2" };
  assert.throws(ambiguous.endpoint);
});

for (const address of ["", "invalid", "::1", "172.17.0.9:4433", "172.17.0.9/path"]) {
  test(`owned provider routing rejects an invalid bridge address: ${address}`, () => {
    const value = fixture();
    value.raw.NetworkSettings.Networks.bridge.IPAddress = address;

    assert.throws(value.endpoint);
  });
}

for (const mode of ["smoke", "comparison", "stress", "skew", "soak", "control-witness"]) {
  test(`${mode} uses the owned provider bridge by default`, () => {
    assert.equal(resolveWorkerProviderTransport(mode, undefined), "owned_bridge");
  });
}

test("only the bounded control diagnostic permits the literal legacy host route", () => {
  assert.equal(resolveWorkerProviderTransport("control-witness", "host"), "host");
  assert.equal(resolveWorkerProviderTransport("control-witness", "owned_bridge"), "owned_bridge");

  for (const mode of ["smoke", "comparison", "stress", "skew", "soak"]) {
    for (const value of ["host", "owned_bridge"]) {
      assert.throws(() => resolveWorkerProviderTransport(mode, value), /CONTROL_WITNESS/u);
    }
  }

  for (const value of ["https://arbitrary.test", "", null, {}, 1]) {
    assert.throws(() => resolveWorkerProviderTransport("control-witness", value));
  }
});
