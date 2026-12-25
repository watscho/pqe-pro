import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { summarizeProfile } from "../scripts/profile-stages-classify.mjs";

const dist = "file:///repository/dist";

/** A profile with one sample of one millisecond for each stack, named from the outside inwards. */
function profileOf(stacks: readonly (readonly [functionName: string, url: string])[][]) {
  const frame = (functionName: string, url: string) => ({ functionName, url, lineNumber: 0 });
  const children: number[] = [];
  const nodes = [{ id: 1, callFrame: frame("(root)", ""), children }];
  const samples = stacks.map((stack) => {
    let siblings = children;
    for (const [functionName, url] of stack) {
      const node = { id: nodes.length + 1, callFrame: frame(functionName, url), children: [] };
      nodes.push(node);
      siblings.push(node.id);
      siblings = node.children;
    }
    return nodes.length;
  });
  return { nodes, samples, timeDeltas: [0, ...samples.map(() => 1000)] };
}

void test("a sample belongs to the innermost stage and to what the check looks at", () => {
  const facade: [string, string] = ["call", `${dist}/execution/application/source-facade.js`];
  const definition: [string, string] = [
    "load",
    `${dist}/execution/application/query-definition.js`,
  ];
  const check: [string, string] = ["assertPlain", `${dist}/execution/domain/query-model.js`];
  const { busyMs, stages, checks } = summarizeProfile(
    profileOf([
      [facade],
      [facade, check],
      [facade, check, ["parse", "file:///repository/node_modules/zod/v4/core/schemas.js"]],
      [definition, check],
      [["accept", `${dist}/protocol/progressive.js`], check],
      [
        ["data", "node:_http_client"],
        ["parse", `${dist}/shared/application/bounded-json.js`],
      ],
      [
        ["data", "node:_http_client"],
        ["push", "node:internal/streams/readable"],
      ],
      [["(garbage collector)", ""]],
      [["(idle)", ""]],
    ]),
  );
  assert.equal(busyMs, 8);
  assert.deepEqual(stages, {
    scheduling: 1,
    checking: 4,
    "reading JSON": 1,
    "calling the source": 1,
    "collecting garbage": 1,
  });
  assert.deepEqual(checks, { "the source answer": 2, "the loader result": 1, "the answer": 1 });
});

// The stages go by file names, so a moved file would silently count as something else.
void test("the files that the stages name exist", () => {
  for (const [path, stage] of [
    ["execution/domain/query-model", "checking"],
    ["execution/application/query-definition", "checking"],
    ["protocol/progressive", "checking"],
    ["protocol/byte-parser", "reading JSON"],
    ["shared/application/bounded-json", "reading JSON"],
    ["execution/infrastructure/http/bounded-https", "calling the source"],
    ["execution/presentation/node/query-server", "answering"],
    ["execution/application/execution-owner", "scheduling"],
    ["execution/application/source-facade", "scheduling"],
    ["browser/store", "store"],
    ["react/hooks", "store"],
  ] as const) {
    assert.ok(existsSync(`src/${path}.ts`), path);
    const { stages } = summarizeProfile(profileOf([[["run", `${dist}/${path}.js`]]]));
    assert.deepEqual(stages, { [stage]: 1 }, path);
  }
});
