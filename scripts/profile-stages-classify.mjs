// Turns a processor profile of V8 into milliseconds per stage. The process that scripts/profile-stages.mjs
// measures and the browser that it drives use the same stages.

/** The first rule that fits a stack, from the running function outwards, names its stage. */
const stages = [
  ["checking", /\/(?:zod|zod\.js)(?:\/|$)|\/execution\/domain\/query-model\.js$/u],
  ["checking", /\/protocol\/(?!byte-parser)[a-z-]+\.js$|\/query-definition\.js$/u],
  ["reading JSON", /\/shared\/application\/bounded-json\.js$|\/protocol\/byte-parser\.js$/u],
  [
    "calling the source",
    /\/execution\/infrastructure\/http\/|^node:(?:_http_client|_http_agent)$/u,
  ],
  ["calling the source", /^node:(?:https|_tls_wrap|tls|_tls_common|internal\/tls\/.*)$/u],
  ["answering", /\/execution\/presentation\/|^node:_http_server$/u],
  ["scheduling", /\/execution\/application\/|\/execution\/infrastructure\/|\/telemetry\//u],
  ["store", /\/dist\/browser\/|\/dist\/react\//u],
  ["React", /\/react\.js$/u],
  ["host", /\/scripts\/profile-|\/profile-page\.js$/u],
];
/** What a check looks at: the first of these outside of the check. */
const checked = [
  ["the source answer", /\/source-facade\.js$/u],
  ["the loader result", /\/query-definition\.js$/u],
  ["the answer", /\/protocol\/(?:progressive|enrichment|snapshot)\.js$/u],
];
const special = {
  "(garbage collector)": "collecting garbage",
  "(program)": "native code",
  "(root)": "native code",
};

function find(rules, stack) {
  for (const { url } of stack) {
    const rule = rules.find(([, pattern]) => pattern.test(url));
    if (rule) {
      return rule[0];
    }
  }
  return undefined;
}

/** Milliseconds per stage, per subject of the checks and per function that ran itself. */
export function summarizeProfile({ nodes, samples, timeDeltas }) {
  const parents = new Map(
    nodes.flatMap(({ id, children = [] }) => children.map((child) => [child, id])),
  );
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const kinds = new Map();
  const kindOf = (id) => {
    const known = kinds.get(id);
    if (known) {
      return known;
    }
    const stack = [];
    for (let next = id; next !== undefined; next = parents.get(next)) {
      stack.push(byId.get(next).callFrame);
    }
    const [{ functionName, url, lineNumber }] = stack;
    const stage = special[functionName] ?? find(stages, stack) ?? "other";
    const subject = stage === "checking" ? (find(checked, stack) ?? "the request") : undefined;
    const file = url.split("/").slice(-1)[0] || "native";
    const kind = {
      idle: functionName === "(idle)",
      stage,
      subject,
      name: `${functionName || "(anonymous)"} ${file}:${lineNumber + 1}`,
    };
    kinds.set(id, kind);
    return kind;
  };
  const totals = { busyMs: 0, stages: {}, checks: {}, functions: {} };
  const add = (group, key, value) => {
    group[key] = (group[key] ?? 0) + value;
  };
  samples.forEach((id, index) => {
    const { idle, stage, subject, name } = kindOf(id);
    // A sample stands for the time until the next one.
    const ms = Math.max(0, timeDeltas[index + 1] ?? 0) / 1000;
    if (idle) {
      return;
    }
    totals.busyMs += ms;
    add(totals.stages, stage, ms);
    add(totals.functions, name, ms);
    if (subject) {
      add(totals.checks, subject, ms);
    }
  });
  const top = Object.entries(totals.functions).sort(([, a], [, b]) => b - a);
  return { ...totals, functions: Object.fromEntries(top.slice(0, 25)) };
}
