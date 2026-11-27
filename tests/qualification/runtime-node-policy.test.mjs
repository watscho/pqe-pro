import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  runtimeEntrypoint,
  runtimeNodeFlags,
} from "../../scripts/qualification/runtime-node-policy.mjs";
import { runtimeDockerfile } from "../../scripts/qualification/image-context.mjs";

const template = await readFile("ops/containers/Runtime.Dockerfile", "utf8");

void test("every production reference role receives an immutable serial V8 launch policy", () => {
  for (const role of ["worker", "control", "provider"]) {
    assert.deepEqual(runtimeEntrypoint(role), ["node", "--single-threaded", "entrypoint.mjs"]);
    assert.deepEqual(runtimeNodeFlags(role), ["--single-threaded"]);
    assert.ok(Object.isFrozen(runtimeEntrypoint(role)));
    assert.ok(Object.isFrozen(runtimeNodeFlags(role)));
    assert.throws(() => runtimeNodeFlags(role).push("--arbitrary-flag"), TypeError);
  }
});

void test("every production image preserves the Dockerfile bytes outside its fixed entrypoint", () => {
  const expected = 'ENTRYPOINT ["node", "--single-threaded", "entrypoint.mjs"]';

  for (const role of ["worker", "control", "provider"]) {
    const rendered = runtimeDockerfile(template, role);

    assert.ok(rendered.includes(expected));
    assert.equal(rendered.replace(expected, 'ENTRYPOINT ["node", "entrypoint.mjs"]'), template);
  }
});

void test("reference Node policy rejects unknown and prototype-like roles", () => {
  for (const role of [undefined, null, {}, 1, "__proto__", "constructor", "--arbitrary-flag"]) {
    assert.throws(() => runtimeNodeFlags(role), /RUNTIME_NODE_POLICY_ROLE/u);
    assert.throws(() => runtimeEntrypoint(role), /RUNTIME_NODE_POLICY_ROLE/u);
    assert.throws(() => runtimeDockerfile(template, role), /RUNTIME_NODE_POLICY_ROLE/u);
  }
});

void test("reference image rendering rejects missing, ambiguous, commented and oversized entrypoints", () => {
  for (const malformed of [
    "FROM fixed\n",
    template + '\nENTRYPOINT ["node", "entrypoint.mjs"]\n',
    template + '\nENTRYPOINT ["sh"]\n',
    template.replace("ENTRYPOINT", "# ENTRYPOINT"),
    "x".repeat(65537),
    undefined,
  ]) {
    for (const role of ["worker", "control", "provider"]) {
      assert.throws(() => runtimeDockerfile(malformed, role), /IMAGE_DOCKERFILE_/u);
    }
  }
});
