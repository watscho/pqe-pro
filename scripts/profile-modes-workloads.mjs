// The queries of scripts/profile-modes.mjs: every mode with the largest page and all its groups.
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { defineContract, defineQuery } from "../dist/exports/server.js";

const names = ["one", "two", "three", "four"];
/** How long the services take, in milliseconds. Every group ends within its default time. */
const rootMs = 40;
const slowMs = 15_000;
export const workloads = {
  page: { mode: "page", route: "ndjson", groupMs: [100, 200, 200, 350] },
  "page as JSON": { mode: "page", route: "json", groupMs: [100, 200, 200, 350] },
  search: { mode: "search", route: "ndjson", groupMs: [100] },
  enrich: { mode: "enrich", route: "enrichment", groupMs: [100, 200] },
  card: { mode: "card", route: "ndjson", groupMs: [100, 200, 200, 350] },
  patient: { mode: "patient", route: "ndjson", groupMs: [100, 200, 200, 5000] },
};

/**
 * What the services return. `typical` fills three tenths of the declared size with an ordinary
 * object and `full` all of it, mostly with text. `dense` holds as many small objects and keys as
 * the limits of a value allow, which costs the most memory per byte. `trimmed` are typical values in
 * the largest answer that a source accepts; the loader receives all of it and drops the rest.
 */
export const valueKinds = ["typical", "full", "dense", "trimmed"];

const ordinary = z.strictObject({
  title: z.string(),
  price: z.strictObject({ amount: z.number(), currency: z.string() }),
  available: z.boolean(),
  tags: z.array(z.string()),
  text: z.string(),
});
const small = z.record(z.string(), z.array(z.strictObject({})));
/** The largest answer that a source accepts, less a little. */
const largestAnswer = 65_000;
/** Close to the 4096 keys and 16384 values that the engine accepts, together with the rows. */
const ballast = {
  objects: Array.from({ length: 6 }, (_, index) =>
    Array(index < 5 ? 200 : 100).fill({ a: 1, b: 2, c: 3 }),
  ),
  numbers: Array(55).fill(Array(200).fill(7)),
};
/** How long the check of the user's rights takes, as a query to a database would. */
const authorizationMs = 20;
const encodedBytes = (value) => Buffer.byteLength(JSON.stringify(value));

function valueOf(kind, id, limit) {
  const named = id === undefined ? {} : { id };
  if (kind !== "dense") {
    const data = {
      title: "An ordinary product name",
      price: { amount: 1999, currency: "EUR" },
      available: true,
      tags: ["new", "sale"],
      text: "",
    };
    const target = kind === "full" ? limit : Math.floor(limit * 0.3);
    data.text = "x".repeat(Math.max(0, target - encodedBytes({ ...named, data })));
    return { ...named, data };
  }
  const data = {};
  // Two empty objects in an array under a short key: 11 bytes for three nodes and one key.
  for (let index = 0; index < 60; index++) {
    const key = String.fromCharCode(97 + (index % 26), 97 + Math.floor(index / 26));
    if (encodedBytes({ ...named, data }) + 40 > limit) {
      break;
    }
    data[key] = [{}, {}];
  }
  return { ...named, data };
}

export function definition(name, kind) {
  const { mode, route, groupMs } = workloads[name];
  const groups = names.slice(0, groupMs.length);
  const value = z.strictObject({ data: kind === "dense" ? small : ordinary });
  const base = value.extend({ id: z.string() });
  const contract = defineContract({
    id: "profile.v1",
    mode,
    input: z.null(),
    base,
    groups: Object.fromEntries(groups.map((group) => [group, value])),
  });
  const { maxPageSize: rows, maxBaseItemBytes, maxGroupValueBytes } = contract.limits;
  const enrichment = route === "enrichment";
  const answer = (item) => z.object({ rows: z.array(item), ballast: z.unknown().optional() });
  const query = defineQuery({
    contract,
    identityContext: z.null(),
    authorizationOutput: z.null(),
    authorize: () => sleep(authorizationMs, null),
    ...(enrichment
      ? { enrichment: true }
      : {
          root: {
            source: "root",
            async load(_input, context) {
              const { rows: items } = await context.call("root", { route: "root" }, answer(base));
              return { items, pageInfo: { endCursor: null, hasNextPage: false } };
            },
          },
        }),
    groups: Object.fromEntries(
      groups.map((group, index) => [
        group,
        {
          source: group,
          timeoutMs: groupMs[index] > 1000 ? slowMs : 700,
          async load({ ids }, context) {
            const { rows: values } = await context.call(group, { route: group }, answer(value));
            return ids.map((id, position) => ({
              id,
              result: { status: "ready", value: values[position] },
            }));
          },
        },
      ]),
    ),
  });
  const ids = Array.from({ length: rows }, (_, index) => `item-${index}`);
  const body = (values) => {
    if (kind !== "trimmed") {
      return { rows: values };
    }
    const free = largestAnswer - encodedBytes({ rows: values, ballast: { ...ballast, text: "" } });
    return { rows: values, ballast: { ...ballast, text: "x".repeat(free) } };
  };
  const answers = {
    root: { delayMs: rootMs, body: body(ids.map((id) => valueOf(kind, id, maxBaseItemBytes))) },
    ...Object.fromEntries(
      groups.map((group, index) => [
        group,
        {
          delayMs: groupMs[index],
          body: body(ids.map(() => valueOf(kind, undefined, maxGroupValueBytes))),
        },
      ]),
    ),
  };
  const request = {
    protocolVersion: 1,
    query: contract.id,
    input: null,
    defer: groups,
    ...(enrichment ? { ids } : {}),
  };
  return {
    query,
    sources: enrichment ? groups : ["root", ...groups],
    maxDurationMs: groupMs.some((time) => time > 1000) ? slowMs : 1500,
    answers,
    path: enrichment ? "/v1/enrichment" : `/v1/query/${route}`,
    request,
    plan: {
      query: contract.id,
      pageSize: rows,
      defer: groups,
      deliveryMode: route === "ndjson" ? "stream" : "aggregate",
    },
  };
}
