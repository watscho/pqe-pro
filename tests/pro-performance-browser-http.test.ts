import assert from "node:assert/strict";
import test from "node:test";
import {
  BrowserHttpObservations,
  browserObservationSnapshot,
  browserObservationSnapshotSchema,
  browserObservationsClean,
  httpFailureOutcome,
} from "./pro/performance/browser-http-observation.ts";
import { attemptResultSchema, evidenceVersion, unexpected } from "./pro/performance/model.ts";

const origin = "https://127.0.0.1:9443";
const endpoint = "/v1/query/json";
const url = origin + endpoint;
const message =
  "Failed to load resource: the server responded with a status of 504 (Gateway Timeout)";

await test("declared HTTP failures remain unexpected workload failures under the original bounds", () => {
  for (const status of [500, 502, 504]) {
    const outcome = httpFailureOutcome(status);
    assert.equal(outcome, "failed");
    const result = attemptResultSchema.parse({
      evidenceVersion,
      rootRequestId: null,
      requestIds: ["api-failure"],
      outcome,
      firstMs: null,
      fullMs: null,
      elapsedMs: 250,
      cancellationFired: false,
      transportClose: "not_opened",
      httpBoundaries: 1,
      rows: 0,
      errorCells: 0,
      skippedCells: 0,
      overloadSkippedCells: 0,
    });

    assert.equal(unexpected(result, false, false), true);
  }

  assert.equal(httpFailureOutcome(429), "rejected");
  assert.equal(httpFailureOutcome(503), "rejected");

  for (const status of [200, 400, 401, 403, 404, 501, 505, Number.NaN]) {
    assert.equal(httpFailureOutcome(status), undefined);
  }
});

for (const responseFirst of [false, true]) {
  await test(`resource logs require a matching owned HTTP response with responseFirst=${String(responseFirst)}`, () => {
    const observed = new BrowserHttpObservations(origin);

    if (responseFirst) {
      observed.response(url, 504);
    }

    assert.equal(observed.console(message, 0, url, 0), true);

    if (!responseFirst) {
      assert.equal(browserObservationsClean(browserObservationSnapshot([], [observed])), false);
      observed.response(url, 504);
    }

    const snapshot = browserObservationSnapshot([], [observed]);
    assert.equal(browserObservationsClean(snapshot), true);
    assert.deepEqual(snapshot.resources, [
      { page: 0, endpoint, status: 504, responses: 1, consoleLogs: 1 },
    ]);
  });
}

await test("application console calls and nonresource errors are never transport observations", () => {
  const observed = new BrowserHttpObservations(origin);
  observed.response(url, 504);

  assert.equal(observed.console(message, 1, url, 0), false);
  assert.equal(observed.console(message, 0, url, 8), false);
  assert.equal(observed.console("application error", 0, url, 0), false);
  assert.equal(observed.console(`${message}\nprivate body`, 0, url, 0), false);
  assert.equal(observed.console(message.replace("504", "401"), 0, url, 0), false);
  assert.equal(
    browserObservationsClean(browserObservationSnapshot(["BROWSER_CONSOLE_ERROR"], [observed])),
    false,
  );
  assert.equal(
    browserObservationsClean(browserObservationSnapshot(["BROWSER_PAGE_ERROR"], [observed])),
    false,
  );
});

await test("foreign origins, assets, unknown routes and credential-bearing URL suffixes stay fatal", () => {
  const observed = new BrowserHttpObservations(origin);

  for (const candidate of [
    "https://foreign.example/v1/query/json",
    "http://127.0.0.1:9443/v1/query/json",
    origin + "/performance.js",
    origin + "/favicon.ico",
    origin + "/v1/unknown",
    url + "?authorization=secret",
    url + "#private",
    "not a URL",
  ]) {
    observed.response(candidate, 504);
    assert.equal(observed.console(message, 0, candidate, 0), false);
  }

  assert.deepEqual(observed.snapshot(), []);
});

await test("one network failure cannot justify duplicate console resource errors", () => {
  const observed = new BrowserHttpObservations(origin);
  observed.response(url, 504);
  observed.console(message, 0, url, 0);
  observed.console(message, 0, url, 0);

  assert.equal(browserObservationsClean(browserObservationSnapshot([], [observed])), false);
});

await test("observations retain only fixed bounded counters and snapshots never share mutable state", () => {
  const observed = new BrowserHttpObservations(origin);
  const paths = ["/v1/query/json", "/v1/query/ndjson", "/v1/enrichment"];
  const statuses = [429, 500, 502, 503, 504];

  for (let repetition = 0; repetition < 20; repetition++) {
    for (const path of paths) {
      for (const status of statuses) {
        const resourceUrl = origin + path;
        observed.response(resourceUrl, status);
        assert.equal(
          observed.console(message.replace("504", String(status)), 0, resourceUrl, 0),
          true,
        );
      }
    }
  }

  assert.equal(observed.snapshot().length, 15);
  const before = browserObservationSnapshot([], [observed]);
  observed.response(url, 504);

  assert.equal(
    before.resources.find((resource) => resource.endpoint === endpoint && resource.status === 504)
      ?.responses,
    20,
  );
  assert.equal(browserObservationsClean(before), true);
  assert.equal(JSON.stringify(before).includes(origin), false);
  assert.equal(JSON.stringify(before).includes("Failed to load resource"), false);
});

await test("browser observation proof rejects duplicate counters, unknown keys and unsafe numbers", () => {
  const observed = new BrowserHttpObservations(origin);
  observed.response(url, 504);
  const snapshot = browserObservationSnapshot([], [observed]);
  const resource = snapshot.resources[0];
  assert.ok(resource);

  for (const candidate of [
    { ...snapshot, resources: [resource, resource] },
    { ...snapshot, privateBody: "secret" },
    { ...snapshot, resources: [{ ...resource, page: 3 }] },
    { ...snapshot, resources: [{ ...resource, responses: -1 }] },
    { ...snapshot, resources: [{ ...resource, responses: 2147483648 }] },
    { ...snapshot, resources: [{ ...resource, status: 401 }] },
  ]) {
    assert.equal(browserObservationSnapshotSchema.safeParse(candidate).success, false);
  }

  assert.equal(browserObservationsClean({ ...snapshot, counterOverflow: true }), false);
  assert.throws(() => browserObservationSnapshot([], [observed, observed, observed, observed]));
});

await test("network diagnostics preserve only owned endpoints and fixed codes without excusing original failures", () => {
  const observed = new BrowserHttpObservations(origin);
  observed.requestFailed(url, "net::ERR_ABORTED", 1);
  assert.equal(observed.networkSnapshot().firstNonAbort, null);
  observed.requestFailed(url, "net::ERR_HTTP2_PROTOCOL_ERROR", 2);
  const first = observed.networkSnapshot();
  observed.requestFailed(url, "net::ERR_HTTP2_PROTOCOL_ERROR", 3);
  observed.requestFailed(origin + "/v1/enrichment", "net::ERR_CONNECTION_RESET", 4);
  observed.requestFailed(url, "private arbitrary exception or token", 5);
  observed.requestFailed(url, "net::" + "private".repeat(30), 6);
  observed.requestFailed(url, undefined, 7);

  for (const foreign of [
    "https://foreign.example/v1/query/json",
    url + "?token=secret",
    url + "#secret",
    origin + "/performance.js",
  ]) {
    observed.requestFailed(foreign, "net::ERR_FAILED", 8);
  }

  const snapshot = browserObservationSnapshot(["BROWSER_CONSOLE_ERROR"], [observed]);
  assert.equal(browserObservationsClean(snapshot), false);
  assert.deepEqual(snapshot.network?.[0]?.firstNonAbort, {
    endpoint,
    code: "ERR_HTTP2_PROTOCOL_ERROR",
    observedAtMs: 2,
  });
  assert.equal(
    first.counters.find((counter) => counter.code === "ERR_HTTP2_PROTOCOL_ERROR")?.count,
    1,
  );
  assert.equal(
    snapshot.network?.[0]?.counters.find((counter) => counter.code === "ERR_HTTP2_PROTOCOL_ERROR")
      ?.count,
    2,
  );
  assert.equal(
    snapshot.network?.[0]?.counters.find((counter) => counter.code === "UNCLASSIFIED")?.count,
    3,
  );
  assert.equal(snapshot.network?.[0]?.counters.length, 4);
  assert.equal(JSON.stringify(snapshot).includes("private"), false);
  assert.equal(JSON.stringify(snapshot).includes(origin), false);
  assert.equal(JSON.stringify(snapshot).includes("secret"), false);
  assert.equal(JSON.stringify(snapshot).includes("net::"), false);
  assert.equal(snapshot.resources.length, 0, "Network diagnostics never invent an HTTP response");
});

await test("network diagnostic snapshots enforce finite bounded counters and retain compatibility with historical observations", () => {
  const observed = new BrowserHttpObservations(origin);

  for (let index = 0; index < 100; index += 1) {
    for (const path of ["/v1/query/json", "/v1/query/ndjson", "/v1/enrichment"]) {
      observed.requestFailed(origin + path, `untrusted-${index}`, index);
    }
  }

  const snapshot = browserObservationSnapshot([], [observed]);
  const network = snapshot.network?.[0];
  assert.ok(network);
  assert.equal(network.counters.length, 3);
  assert.ok(
    network.counters.every((counter) => counter.count === 100 && counter.code === "UNCLASSIFIED"),
  );
  assert.equal(network.firstNonAbort?.observedAtMs, 0);
  const { network: omitted, ...historical } = snapshot;
  assert.ok(omitted);
  assert.equal(browserObservationSnapshotSchema.safeParse(historical).success, true);

  for (const invalid of [
    { ...snapshot, network: [network, network] },
    { ...snapshot, network: [{ ...network, page: 3 }] },
    {
      ...snapshot,
      network: [{ ...network, counters: [...network.counters, ...network.counters] }],
    },
    {
      ...snapshot,
      network: [{ ...network, firstNonAbort: { endpoint, code: "ERR_ABORTED", observedAtMs: 0 } }],
    },
    {
      ...snapshot,
      network: [
        { ...network, firstNonAbort: { endpoint, code: "ERR_FAILED", observedAtMs: Infinity } },
      ],
    },
    { ...snapshot, network: [{ ...network, counters: [{ endpoint, code: "private", count: 1 }] }] },
    {
      ...snapshot,
      network: [{ ...network, counters: [{ endpoint, code: "ERR_FAILED", count: -1 }] }],
    },
  ]) {
    assert.equal(browserObservationSnapshotSchema.safeParse(invalid).success, false);
  }

  for (const invalidTime of [NaN, Infinity, -1]) {
    observed.requestFailed(url, "net::ERR_CONNECTION_RESET", invalidTime);
  }

  assert.equal(observed.networkSnapshot().overflow, true);
  assert.deepEqual(observed.networkSnapshot().counters, network.counters);
});
