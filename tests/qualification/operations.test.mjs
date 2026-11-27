import assert from "node:assert/strict";
import test from "node:test";
import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve, relative } from "node:path";
import ts from "typescript";
import { BoundedTelemetry } from "../../src/telemetry/bounded.ts";
import { ResourceMetrics } from "../../src/telemetry/resources.ts";
import { poolMetrics, processMetrics } from "../../src/shared/infrastructure/component-metrics.ts";

const root = resolve(import.meta.dirname, "../..");
const fixtures = "ops/observability-qualification";
async function json(path) {
  const bytes = await readFile(resolve(root, path));
  assert.ok(bytes.length <= 262144, "Authored JSON inputs have a fixed byte cap");
  return JSON.parse(bytes.toString("utf8"));
}
const contract = await json(`${fixtures}/contract.json`);
const production = await json("ops/observability/alerts.rules.json");
const components = await json("ops/observability/component.rules.json");
const qualification = await json(`${fixtures}/component.rules.json`);
const unit = await json(`${fixtures}/rules.test.json`);
const config = await json(`${fixtures}/prometheus.fixture.json`);
const workerRules = production.groups.flatMap((group) => group.rules);
const componentRules = components.groups.flatMap((group) => group.rules);
const productionRules = [...workerRules, ...componentRules];
const qualificationRules = qualification.groups.flatMap((group) => group.rules);
const rules = new Map(
  [...productionRules, ...qualificationRules].map((rule) => [rule.alert, rule]),
);

function fields(series) {
  const match = /^(pqe_[a-z0-9_]+|up)\{([^{}]*)\}$/u.exec(series);
  assert.ok(match, "Synthetic input uses bounded explicit ASCII label sets");
  const entries = [...match[2].matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="([^"\\]*)"/gu)];
  assert.equal(entries.map((entry) => entry[0]).join(","), match[2]);
  const labels = Object.fromEntries(entries.map((entry) => [entry[1], entry[2]]));
  assert.equal(Object.keys(labels).length, entries.length);
  return { metric: match[1], labels };
}
function names(text) {
  return new Set([...text.matchAll(/^(pqe_[a-z0-9_]+)(?:\{| )/gmu)].map((match) => match[1]));
}
function metricReferences(expression) {
  return new Set(expression.match(/\bpqe_[a-z0-9_]+\b/gu) ?? []);
}
async function literalMetrics(path) {
  const source = ts.createSourceFile(
    path,
    await readFile(resolve(root, path), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const result = new Set();
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "metricLine" &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      result.add(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return result;
}
function workerNames() {
  const collector = new BoundedTelemetry(["fixture.query.v1"]);
  collector.emit({
    name: "execution_terminal",
    value: 1,
    labels: { query: "fixture.query.v1", status: "full" },
  });
  collector.terminal({
    requestId: "fixture-request",
    route: "stream",
    transport: "finished",
    logical: "full",
    cleanup: "released",
    elapsedMs: 10,
    rootElapsedMs: 1,
    requestedGroups: 1,
  });
  collector.span({
    requestId: "fixture-request",
    operationId: "fixture-operation",
    sourceId: "data",
    kind: "root",
    phase: "physical",
    outcome: "settled",
    elapsedMs: 1,
  });
  const phase = {
    requestId: "fixture-request",
    operationId: null,
    elapsedMs: 1,
    amount: 0,
    reason: "none",
  };
  for (const event of [
    { phase: "preparation", kind: "request", outcome: "success" },
    { phase: "source_dispatch", kind: "root", outcome: "observed", amount: 1 },
    { phase: "publication", kind: "request", outcome: "accepted", amount: 100 },
    { phase: "writer_accepted", kind: "transport", outcome: "accepted", amount: 100 },
    { phase: "writer_buffer", kind: "transport", outcome: "observed", amount: 120 },
    { phase: "cell_outcome", kind: "group", outcome: "ready", amount: 18 },
    {
      phase: "protocol_fault",
      kind: "request",
      outcome: "failed",
      reason: "invalid_result",
      amount: 1,
    },
    {
      phase: "remote_unknown",
      kind: "group",
      outcome: "observed",
      reason: "remote_unknown",
      amount: 1,
    },
  ]) {
    collector.phase({ ...phase, ...event });
  }
  assert.equal(collector.snapshot().rejectedTelemetry, 0);
  const resource = new ResourceMetrics(["data"]).render({
    ready: true,
    draining: false,
    owned: 0,
    preparations: 0,
    executions: 0,
    memoryBytes: 0,
    quarantine: 0,
    rssBytes: 1024,
    heapUsedBytes: 512,
    eventLoopP99Ms: 1,
    sources: [
      {
        id: "data",
        capacityScope: "local_and_remote",
        active: 0,
        queued: 0,
        debt: 0,
        businessCalls: 1,
        controlStatements: 3,
        unknownRemoteOutcomes: 0,
      },
    ],
  });
  return names(collector.prometheus() + resource);
}
const pool = {
  total: 2,
  idle: 0,
  queued: 1,
  fenced: false,
  closed: false,
  configuredMaximumUnits: 4,
};
const roleMetrics = new Map([
  ["pqe-worker", workerNames()],
  [
    "pqe-control",
    new Set([
      ...(await literalMetrics("src/reference-control/runtime.ts")),
      ...names(poolMetrics("control", pool) + processMetrics("control").prometheus),
    ]),
  ],
  [
    "pqe-provider",
    new Set([
      ...(await literalMetrics("src/reference-provider/runtime.ts")),
      ...names(poolMetrics("provider", pool) + processMetrics("provider").prometheus),
    ]),
  ],
]);
const known = new Set([...roleMetrics.values()].flatMap((value) => [...value]));

await test("offline operations fixtures pin the exact cached image and have no scrape, notification or network target", async () => {
  assert.equal(contract.prometheus.reference, "prom/prometheus:v3.15.1");
  assert.equal(
    contract.prometheus.imageId,
    "sha256:fa3302279710be2f21a8301ec17a8b4f2301fd829bd113839b3b6b02b6f191a2",
  );
  assert.equal(contract.prometheus.downloadsAllowed, false);
  assert.equal(contract.prometheus.network, "none");
  assert.equal(contract.prometheus.memoryBytes, 268435456);
  assert.deepEqual(config.scrape_configs, []);
  assert.equal(config.alerting, undefined);
  assert.equal(config.remote_write, undefined);
  assert.equal(config.remote_read, undefined);
  assert.deepEqual(config.rule_files, unit.rule_files);
  assert.deepEqual(unit.rule_files, [
    "/workspace/ops/observability/alerts.rules.json",
    "/workspace/ops/observability/component.rules.json",
    "/workspace/ops/observability-qualification/component.rules.json",
    "/workspace/ops/observability-qualification/dashboard.rules.json",
  ]);
  for (const path of unit.rule_files) {
    assert.match(
      path,
      /^\/workspace\/ops\/(?:observability|observability-qualification)\/[a-z.-]+\.json$/u,
    );
    const local = resolve(root, path.slice("/workspace/".length));
    assert.ok(!relative(root, local).startsWith(".."));
    await readFile(local);
  }
  assert.equal(unit.fuzzy_compare, false);
  assert.equal(unit.evaluation_interval, "15s");
  assert.equal(config.global.evaluation_interval, "15s");
  assert.equal(contract.noExternalPublication, true);
});

await test("reference alerts retain exact safety thresholds and adopt explicit component diagnostics", () => {
  assert.equal(contract.productionRules, 14);
  assert.equal(contract.referenceWorkerRules, 10);
  assert.equal(contract.referenceComponentRules, 4);
  assert.equal(contract.qualificationOnlyRules, 4);
  assert.equal(contract.ruleTests, 27);
  assert.equal(contract.alertChecks, 89);
  assert.equal(productionRules.length, contract.productionRules);
  assert.equal(workerRules.length, contract.referenceWorkerRules);
  assert.equal(componentRules.length, contract.referenceComponentRules);
  for (const rule of componentRules) {
    const proposal = qualificationRules.find(
      (item) => item.alert === rule.alert.replace("Pqe", "PqeQualification"),
    );
    assert.ok(proposal);
    assert.equal(rule.expr, proposal.expr);
    assert.equal(rule.for, proposal.for);
    assert.equal(rule.labels.severity, proposal.labels.severity);
    assert.equal(rule.labels.qualification, undefined);
    assert.doesNotMatch(rule.alert, /Qualification/u);
  }
  assert.equal(
    rules.get("PqeMetricsUnavailable").expr,
    'up{job=~"pqe-worker|pqe-control|pqe-provider"} == 0',
  );
  assert.equal(rules.get("PqeMetricsUnavailable").for, "30s");
  assert.equal(
    rules.get("PqeMissingMetricsRole").expr,
    'absent(up{job="pqe-worker"}) or absent(up{job="pqe-control"}) or absent(up{job="pqe-provider"})',
  );
  assert.equal(rules.get("PqeMissingMetricsRole").for, "30s");
  assert.equal(qualificationRules.length, contract.qualificationOnlyRules);
  assert.equal(rules.size, productionRules.length + qualificationRules.length);
  const byName = new Map(productionRules.map((rule) => [rule.alert, rule]));
  assert.equal(byName.get("PqeSourceCancellationDebt").expr, "pqe_source_cancellation_debt > 0");
  assert.equal(byName.get("PqeSourceCancellationDebt").for, "0s");
  assert.equal(byName.get("PqeRssLimitExceeded").expr, "pqe_process_rss_bytes > 805306368");
  assert.equal(byName.get("PqeHeapLimitExceeded").expr, "pqe_process_heap_used_bytes > 402653184");
  assert.equal(
    byName.get("PqeWorkerNotReady").expr,
    "pqe_ready == 0 and on(job,instance) pqe_draining == 0",
  );
  assert.equal(byName.get("PqeWorkerNotReady").for, "30s");
  assert.equal(byName.get("PqeProtocolFault").for, "0s");
  for (const rule of qualificationRules) {
    assert.match(rule.alert, /^PqeQualification/u);
    assert.equal(rule.labels.qualification, "only");
    assert.ok(!byName.has(rule.alert));
  }
  assert.equal(rules.get("PqeQualificationStoreQueue").for, "30s");
  assert.equal(rules.get("PqeQualificationControlDebt").for, "0s");
});

await test("every rule test references a real rule with exact production annotations, rule labels and bounded series", () => {
  assert.equal(unit.tests.length, contract.ruleTests);
  const covered = new Set();
  let assertions = 0;
  for (const scenario of unit.tests) {
    assert.equal(scenario.interval, "15s");
    assert.ok(scenario.input_series.length <= 4);
    assert.ok(scenario.alert_rule_test.length >= 1 && scenario.alert_rule_test.length <= 5);
    for (const sample of scenario.input_series) {
      const input = fields(sample.series);
      assert.ok(
        input.metric === "up" || roleMetrics.get(input.labels.job)?.has(input.metric),
        `${input.metric} must belong to the actual declared role`,
      );
      assert.match(input.labels.instance, /^(?:worker|control|provider)-[12]$/u);
      assert.ok(sample.values.length < 128);
      assert.doesNotMatch(
        sample.series,
        /tenant|principal|request_id|operation_id|cursor|authorization/u,
      );
    }
    for (const check of scenario.alert_rule_test) {
      const rule = rules.get(check.alertname);
      assert.ok(rule);
      assert.match(check.eval_time, /^[0-9]+[sm]$/u);
      assert.ok(check.exp_alerts.length <= 3);
      for (const expected of check.exp_alerts) {
        assert.deepEqual(expected.exp_annotations, rule.annotations);
        for (const [label, value] of Object.entries(rule.labels)) {
          assert.equal(expected.exp_labels[label], value);
        }
      }
      assertions++;
      covered.add(check.alertname);
    }
  }
  assert.equal(assertions, contract.alertChecks);
  assert.deepEqual([...covered].sort(), [...rules.keys()].sort());
});

await test("rule selectors and both dashboards use real exported metric names and registered datasource references", async () => {
  for (const rule of rules.values()) {
    for (const name of metricReferences(rule.expr)) {
      assert.ok(known.has(name), `Rule references unknown exporter metric ${name}`);
    }
  }
  const dashboards = [
    [contract.workerDashboard, contract.workerPanels],
    [contract.componentDashboard, contract.componentPanels],
  ];
  const syntax = await json(`${fixtures}/dashboard.rules.json`);
  const recordings = syntax.groups.flatMap((group) => group.rules);
  assert.equal(recordings.length, contract.dashboardRecordingRules);
  const expected = [];
  for (const [role, path] of [
    ["worker", contract.workerDashboard],
    ["components", contract.componentDashboard],
  ]) {
    const dashboard = await json(path);
    for (const panel of dashboard.panels) {
      for (const target of panel.targets ?? []) {
        expected.push({
          record: `pqe_qualification_dashboard_${role}_${panel.id}_${target.refId.toLowerCase()}`,
          expr: `label_replace((${target.expr.replaceAll("$job", "pqe-worker")}), "pqe_qualification_metric", "$1", "__name__", "(.+)")`,
          labels: { qualification: "only" },
        });
      }
    }
  }
  assert.deepEqual(
    recordings,
    expected,
    "Promtool parses exact dashboard expressions with a fixed job and metric-name-preserving recording wrapper",
  );
  const uids = new Set();
  for (const [path, count] of dashboards) {
    const dashboard = await json(path);
    assert.equal(dashboard.schemaVersion, 39);
    assert.equal(dashboard.editable, false);
    assert.equal(dashboard.panels.length, count);
    assert.ok(!uids.has(dashboard.uid));
    uids.add(dashboard.uid);
    assert.equal(new Set(dashboard.panels.map((panel) => panel.id)).size, dashboard.panels.length);
    const datasource = dashboard.templating.list.find((entry) => entry.name === "DS_PROMETHEUS");
    assert.equal(datasource.type, "datasource");
    assert.equal(datasource.query, "prometheus");
    for (const panel of dashboard.panels) {
      assert.ok(["text", "timeseries"].includes(panel.type));
      assert.ok(panel.gridPos.w >= 1 && panel.gridPos.w + panel.gridPos.x <= 24);
      for (const target of panel.targets ?? []) {
        assert.equal(panel.datasource.type, "prometheus");
        assert.equal(panel.datasource.uid, "${DS_PROMETHEUS}");
        for (const name of metricReferences(target.expr)) {
          assert.ok(known.has(name), `Dashboard references unknown exporter metric ${name}`);
        }
        assert.doesNotMatch(target.expr, /tenant|principal|request_id|operation_id|cursor/u);
      }
    }
  }
});

await test("pending, drain, exact-boundary and recovery expectations are explicit without treating absent metrics as healthy", () => {
  const readiness = unit.tests.find((value) => value.name.startsWith("readiness is pending"));
  assert.deepEqual(
    readiness.alert_rule_test.map((check) => [check.eval_time, check.exp_alerts.length]),
    [
      ["15s", 0],
      ["30s", 0],
      ["45s", 1],
      ["60s", 0],
    ],
  );
  const drain = unit.tests.find((value) => value.name.startsWith("intentional drain"));
  assert.equal(
    drain.alert_rule_test.find((check) => check.alertname === "PqeWorkerNotReady").exp_alerts
      .length,
    0,
  );
  assert.equal(
    drain.alert_rule_test.find((check) => check.alertname === "PqeSourceCancellationDebt")
      .exp_alerts.length,
    1,
  );
  const queue = unit.tests.find((value) =>
    value.name.startsWith("qualification component pressure"),
  );
  assert.deepEqual(
    queue.alert_rule_test.map((check) => check.exp_alerts.length),
    [0, 0, 2, 0],
  );
  const absent = unit.tests.find((value) => value.name.startsWith("missing worker metric"));
  assert.deepEqual(absent.input_series, []);
  assert.ok(absent.alert_rule_test.every((check) => check.exp_alerts.length === 0));
  assert.match(contract.scope, /synthetic/u);
});

await test("unidentified debt and permanent pool fences are not silently zeroed by synthetic recovery fixtures", () => {
  const retained = unit.tests.find((value) => value.name.startsWith("known debt can recover"));
  const unidentified = retained.input_series.find(
    (sample) => fields(sample.series).labels.state === "unidentified",
  );
  assert.equal(unidentified.values, "0 1 1 1 1 1 1");
  assert.ok(
    retained.alert_rule_test
      .at(-1)
      .exp_alerts.some((alert) => alert.exp_labels.state === "unidentified"),
  );
  const fenced = unit.tests.find((value) => value.name.startsWith("fenced pool never reopens"));
  assert.equal(fenced.input_series[0].values, "0 1 1 1 1 1 1");
  assert.equal(fenced.alert_rule_test.at(-1).exp_alerts.length, 1);
  const local = unit.tests.find((value) => value.name.startsWith("only local io unknowns"));
  assert.ok(local.input_series.every((sample) => sample.values === "0 1+0x27"));
  assert.equal(
    local.alert_rule_test.at(-1).exp_alerts.length,
    0,
    "Rolling alert recovery is not counter erasure or remote settlement",
  );
  assert.equal(contract.noSyntheticDebtRelease, true);
});

await test("runbook annotations resolve to existing English headings and qualification assets contain no executable hooks or credentials", async () => {
  for (const rule of rules.values()) {
    const [path, anchor] = rule.annotations.runbook.split("#");
    assert.match(path, /^docs\/operations\/[a-z-]+\.md$/u);
    const text = await readFile(resolve(root, path), "utf8");
    const headings = text
      .split("\n")
      .filter((line) => /^#{1,6} /u.test(line))
      .map((line) =>
        line
          .replace(/^#{1,6} /u, "")
          .toLowerCase()
          .replace(/[^a-z0-9 -]/gu, "")
          .trim()
          .replace(/\s+/gu, "-"),
      );
    assert.ok(headings.includes(anchor), `Missing runbook anchor ${anchor}`);
  }
  for (const file of await readdir(resolve(root, fixtures))) {
    assert.match(file, /^[a-z.-]+\.json$/u);
    const raw = await readFile(resolve(root, fixtures, file), "utf8");
    assert.doesNotMatch(
      raw,
      /BEGIN (?:RSA |EC )?PRIVATE KEY|Bearer [a-zA-Z0-9_-]{24}|eyJ[a-zA-Z0-9_-]{30}/u,
    );
    const value = JSON.parse(raw);
    assert.equal(value.exec, undefined);
    assert.equal(value.command, undefined);
  }
});

await test("qualification contract binds the reviewed production alert and dashboard bytes", async () => {
  assert.deepEqual(Object.keys(contract.sourceSnapshotHashes).sort(), [
    "ops/observability/alerts.rules.json",
    "ops/observability/component.rules.json",
    "ops/observability/dashboard.json",
  ]);
  for (const [path, expected] of Object.entries(contract.sourceSnapshotHashes)) {
    assert.ok(
      [
        "ops/observability/alerts.rules.json",
        "ops/observability/component.rules.json",
        "ops/observability/dashboard.json",
      ].includes(path),
    );
    assert.equal(
      createHash("sha256")
        .update(await readFile(resolve(root, path)))
        .digest("hex"),
      expected,
    );
  }
});

await test("all fixed reference roles have explicit scrape and absence pending, firing and recovery cases", () => {
  for (const role of ["worker", "control", "provider"]) {
    for (const kind of ["failed scrape", "missing"]) {
      const name =
        kind === "missing" ? `reference missing ${role} role` : `reference ${role} failed scrape`;
      const scenario = unit.tests.find((item) => item.name.startsWith(name));
      assert.ok(scenario);
      assert.deepEqual(
        scenario.alert_rule_test.map((check) => check.exp_alerts.length),
        [0, 0, 1, 0],
      );
      const firing = scenario.alert_rule_test[2].exp_alerts[0];
      assert.equal(firing.exp_labels.job, `pqe-${role}`);
      if (kind === "missing") {
        assert.equal(firing.exp_labels.instance, undefined);
      }
    }
  }
  const allMissing = unit.tests.find((item) => item.name.startsWith("reference all required"));
  assert.equal(allMissing.alert_rule_test[0].exp_alerts.length, 3);
  for (const prefix of ["known debt can recover", "fenced pool never reopens"]) {
    const original = unit.tests.find((item) => item.name.startsWith(prefix));
    const adopted = unit.tests.find((item) => item.name === `adopted reference: ${original.name}`);
    assert.deepEqual(adopted.input_series, original.input_series);
    assert.ok(adopted.alert_rule_test.at(-1).exp_alerts.length > 0);
  }
});
