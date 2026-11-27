import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import { createHash } from "node:crypto";
import { dockerBuildDiagnostic } from "../../scripts/qualification/docker-build-diagnostic.mjs";
import { referenceNodeImageId } from "../../scripts/qualification/image-context.mjs";

// These are static authoring contracts. Actual reproducibility requires the serial Docker runs.
const source = await readFile("scripts/qualification/build-images.mjs", "utf8");
const dockerfile = await readFile("ops/containers/Runtime.Dockerfile", "utf8");
const tree = ts.createSourceFile("build-images.mjs", source, ts.ScriptTarget.Latest, true);
const declarations = new Map();
function visit(node) {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
    declarations.set(node.name.text, node.initializer);
  }
  ts.forEachChild(node, visit);
}
visit(tree);
const text = (name) => {
  const node = declarations.get(name);
  assert.ok(node, `Missing declaration: ${name}`);
  return node.getText(tree);
};

await test("image exporter explicitly rewrites layer timestamps with fixed nonpublishing compression", () => {
  assert.equal(dockerfile.split("\n")[0], `ARG BASE_IMAGE=node@${referenceNodeImageId}`);
  const frozen = declarations.get("buildProfile");
  assert.ok(ts.isCallExpression(frozen));
  const profile = frozen.arguments[0];
  assert.ok(profile && ts.isObjectLiteralExpression(profile));
  const exporter = profile.properties.find(
    (property) => property.name?.getText(tree) === "exporter",
  );
  assert.ok(exporter && ts.isPropertyAssignment(exporter));
  assert.ok(ts.isStringLiteral(exporter.initializer));
  const parameters = exporter.initializer.text.split(",").map((entry) => entry.split("="));
  assert.equal(new Set(parameters.map(([key]) => key)).size, parameters.length);
  assert.deepEqual(Object.fromEntries(parameters), {
    type: "image",
    push: "false",
    "rewrite-timestamp": "true",
    compression: "gzip",
    "compression-level": "6",
    "force-compression": "true",
    "oci-mediatypes": "true",
    unpack: "false",
  });
  const arguments_ = declarations.get("buildArguments");
  assert.ok(ts.isArrayLiteralExpression(arguments_));
  const values = arguments_.elements.map((element) => element.getText(tree));
  const output = values.indexOf('"--output"');
  assert.ok(output > 0);
  assert.equal(values.lastIndexOf('"--output"'), output);
  assert.equal(values[output + 1], "buildProfile.exporter");
  assert.ok(values.includes('"SOURCE_DATE_EPOCH=0"'));
  assert.ok(values.includes('"--provenance=false"'));
  assert.ok(values.includes('"--sbom=false"'));
});

await test("Docker build failures retain a fixed UTF-8 diagnostic bounded in bytes and characters", () => {
  const stderr =
    "build progress\n" +
    "😀".repeat(40000) +
    '\nERROR: exporter option "rewrite-timestamp" conflicts with "unpack"\n';
  for (const arguments_ of [["build"], ["buildx", "build"]]) {
    const diagnostic = dockerBuildDiagnostic("docker", arguments_, stderr);
    assert.ok(diagnostic);
    assert.equal(diagnostic.path, "docker-build-failure.stderr.log");
    assert.ok(diagnostic.bytes <= 65536 && diagnostic.characters <= 65536);
    assert.equal(diagnostic.sourceBytes, Buffer.byteLength(stderr));
    assert.equal(diagnostic.bytes, diagnostic.contents.byteLength);
    assert.equal(diagnostic.truncated, true);
    assert.ok(diagnostic.contents.toString("utf8").endsWith('conflicts with "unpack"\n'));
    assert.ok(!diagnostic.contents.toString("utf8").includes("�"));
    assert.equal(diagnostic.sha256, createHash("sha256").update(diagnostic.contents).digest("hex"));
  }
  const short = dockerBuildDiagnostic("docker", ["build"], "fixed failure\n");
  assert.ok(short);
  assert.equal(short.truncated, false);
  assert.equal(short.contents.toString("utf8"), "fixed failure\n");
  for (const [command, arguments_, value] of [
    ["npm", ["ci"], "private npm output"],
    ["docker", ["inspect"], "private inspection output"],
    ["docker", ["run"], "private runtime output"],
    ["docker", ["buildx", "inspect"], "private builder output"],
    ["docker", ["build"], { stderr: "untrusted object" }],
  ]) {
    assert.equal(dockerBuildDiagnostic(command, arguments_, value), undefined);
  }
});

await test("image recipe binds normalized context modes and metadata to the artifact identity", () => {
  const recipes = [];
  function find(node) {
    if (ts.isBinaryExpression(node) && node.left.getText(tree) === "record.artifactHash") {
      recipes.push(node.right.getText(tree));
    }
    ts.forEachChild(node, find);
  }
  find(tree);
  assert.equal(recipes.length, 1);
  assert.match(recipes[0], /contextMetadata: record\.contextMetadata/u);
  assert.match(recipes[0], /contextHashes: record\.contextHashes/u);
  assert.match(text("rebuildContext"), /join\(output, `\$\{role\}-rebuild-context`\)/u);
});
