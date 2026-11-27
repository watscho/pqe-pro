import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import ts from "typescript";
import { assertionRecord } from "../../scripts/qualification/assertion-reporter.mjs";
import { sourceManifest, verificationPlan } from "../../scripts/qualification/plan.mjs";
import {
  validateObligationInventory,
  matchAssertionRecords,
} from "../../scripts/qualification/gate-coverage.mjs";

await test("all 25 gate obligations bind real frozen prerequisites and actual source assertion names", async () => {
  const source = await sourceManifest();
  const plan = verificationPlan("release", "base", "artifact");
  const inventory = validateObligationInventory(
    JSON.parse(await readFile("ops/ci/gate-obligations.json", "utf8")),
    source,
    new Set(plan.map((step) => step.id)),
  );
  const names = new Map();
  for (const gate of inventory.gates) {
    for (const item of gate.obligations) {
      if (item.proofKind !== "node-test") {
        continue;
      }
      if (item.producer === "scripts/test-consumers.mjs") {
        assert.equal(item.assertionId, item.producer);
        assert.equal(item.stepId, "packed-consumers");
        continue;
      }
      if (!names.has(item.producer)) {
        const text = await readFile(item.producer, "utf8");
        const tree = ts.createSourceFile(item.producer, text, ts.ScriptTarget.Latest, true);
        const tests = new Set();
        function visit(node) {
          if (ts.isCallExpression(node) && node.expression.getText(tree) === "test") {
            const first = node.arguments[0];
            if (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) {
              tests.add(first.text);
            } else if (
              ts.isTemplateExpression(first) &&
              first.templateSpans.length === 1 &&
              first.templateSpans[0].expression.getText(tree) === "profile"
            ) {
              for (const profile of ["pg17", "pg18"]) {
                tests.add(first.head.text + profile + first.templateSpans[0].literal.text);
              }
            }
          }
          ts.forEachChild(node, visit);
        }
        visit(tree);
        names.set(item.producer, tests);
      }
      assert.equal(names.get(item.producer).has(item.assertionId), true, item.id);
    }
  }
  assert.equal(
    inventory.gates.reduce((total, gate) => total + gate.obligations.length, 0),
    206,
  );
  const observedSteps = new Set(
    inventory.gates
      .flatMap((gate) => gate.obligations)
      .filter((item) => item.proofKind === "node-test")
      .map((item) => item.stepId),
  );
  for (const step of plan.filter(
    (entry) =>
      /^(?:native|release)-/u.test(entry.id) ||
      ["units", "qualification-contracts", "packed-consumers"].includes(entry.id),
  )) {
    assert.equal(observedSteps.has(step.id), true, `Missing actual assertion coverage: ${step.id}`);
  }
});

await test("registered-session source names retain profile identity through the actual assertion reporter", async () => {
  const producer = "tests/pro/registered-session-native.ts";
  const sourceText = await readFile(producer, "utf8");
  const tree = ts.createSourceFile(producer, sourceText, ts.ScriptTarget.Latest, true);
  const templates = [];

  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(tree) === "t.test") {
      templates.push(node.arguments[0]);
    }

    ts.forEachChild(node, visit);
  }

  visit(tree);
  assert.equal(templates.length, 1);
  const template = templates[0];
  assert.ok(ts.isTemplateExpression(template));
  const source = { files: { [producer]: "a".repeat(64) } };
  const records = ["pg17", "pg18"].map((profile) => {
    const values = new Map([
      ["fixture.proof.sourceProfile", profile],
      ["id", "RSN1"],
      ["title", "shared native invariant"],
    ]);
    let name = template.head.text;

    for (const span of template.templateSpans) {
      const value = values.get(span.expression.getText(tree));
      assert.equal(typeof value, "string");
      name += value + span.literal.text;
    }

    assert.equal(name, `${profile}: RSN1 shared native invariant`);
    const record = assertionRecord({
      type: "test:pass",
      data: { file: resolve(producer), name, nesting: 1 },
    });
    assert.ok(record);

    return record;
  });
  const obligations = records.map((record) => ({
    producer: record.file,
    assertionId: record.name,
  }));

  matchAssertionRecords(records, obligations, source);
  const unscoped = records.map((record) => ({
    ...record,
    name: record.name.replace(/^pg(?:17|18): /u, ""),
  }));
  assert.throws(() => matchAssertionRecords(unscoped, [], source), /GATE_ASSERTION_DUPLICATE/u);
});

await test("gate inventory rejects duplicate, foreign, missing-step and unknown-key obligations", async () => {
  const source = await sourceManifest();
  const steps = new Set(verificationPlan("release", "base", "artifact").map((step) => step.id));
  const original = JSON.parse(await readFile("ops/ci/gate-obligations.json", "utf8"));
  for (const corrupt of [
    (value) => {
      value.gates[1].id = value.gates[0].id;
    },
    (value) => {
      value.gates[0].obligations.push(value.gates[0].obligations[0]);
    },
    (value) => {
      value.gates[0].obligations[0].producer = "foreign.ts";
    },
    (value) => {
      value.gates[0].obligations[0].stepId = "unexecuted";
    },
    (value) => {
      value.gates[0].obligations[0].status = "passed";
    },
  ]) {
    const changed = structuredClone(original);
    corrupt(changed);
    assert.throws(() => validateObligationInventory(changed, source, steps));
  }
});

await test("actual assertion matching rejects absent, duplicate, skipped, todo, failed and foreign observations", () => {
  const source = { files: { "tests/actual.test.ts": "hash" } };
  const obligations = [{ producer: "tests/actual.test.ts", assertionId: "owned cleanup" }];
  const observation = {
    version: 1,
    event: "test:pass",
    file: "tests/actual.test.ts",
    name: "owned cleanup",
    status: "passed",
    nesting: 0,
  };
  matchAssertionRecords([observation], obligations, source);
  for (const records of [
    [],
    [observation, observation],
    [{ ...observation, status: "skipped" }],
    [{ ...observation, status: "todo" }],
    [{ ...observation, event: "test:fail", status: "failed" }],
    [{ ...observation, file: "tests/foreign.test.ts" }],
    [{ ...observation, name: "another assertion" }],
  ]) {
    assert.throws(() => matchAssertionRecords(records, obligations, source));
  }
});
