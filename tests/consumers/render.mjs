import { createElement, StrictMode } from "react";
import { renderToString } from "react-dom/server";
import { serializePublicSnapshot } from "progressive-query-engine/protocol";
import { Panel, observed } from "./component.mjs";
import { contract, initialSnapshot } from "./fixture.mjs";

const first = renderToString(createElement(StrictMode, null, createElement(Panel)));
const firstStore = observed.store;
const second = renderToString(createElement(StrictMode, null, createElement(Panel)));

if (firstStore === observed.store || observed.opens) {
  throw new Error("SSR_STORE_OWNERSHIP");
}

const snapshot = serializePublicSnapshot(contract, ["owner"], initialSnapshot());
process.stdout.write(JSON.stringify({ first, second, snapshot }) + "\n");
