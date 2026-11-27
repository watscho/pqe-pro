import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createElement, StrictMode } from "react";
import { renderToString } from "react-dom/server";
import { serializePublicSnapshot } from "progressive-query-engine/protocol";
import { NativePanel, nativeObserved } from "./native-panel.tsx";
import { nativeContract, nativeGroups } from "./native-contract.ts";

const initial = JSON.parse(await readFile(process.argv[2], "utf8"));
const first = renderToString(
  createElement(StrictMode, null, createElement(NativePanel, { initial })),
);
const firstStore = nativeObserved.store;
const second = renderToString(
  createElement(StrictMode, null, createElement(NativePanel, { initial })),
);
assert.notEqual(firstStore, nativeObserved.store);
assert.equal(nativeObserved.opens, 0);
assert.equal(first, second);
const snapshot = serializePublicSnapshot(nativeContract, nativeGroups, initial);
process.stdout.write(
  JSON.stringify({
    markup: first,
    snapshot,
    ids: initial.initial.page.items.map((item) => item.id),
  }) + "\n",
);
