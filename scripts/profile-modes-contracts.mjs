// The contracts of scripts/profile-modes-workloads.mjs. The page of scripts/profile-stages.mjs uses
// them in a browser, so nothing here depends on Node.
import { z } from "zod";
import { defineContract } from "../dist/exports/browser.js";

const names = ["one", "two", "three", "four"];
export const workloads = {
  page: { mode: "page", route: "ndjson", groupMs: [100, 200, 200, 350] },
  "page as JSON": { mode: "page", route: "json", groupMs: [100, 200, 200, 350] },
  search: { mode: "search", route: "ndjson", groupMs: [100] },
  enrich: { mode: "enrich", route: "enrichment", groupMs: [100, 200] },
  card: { mode: "card", route: "ndjson", groupMs: [100, 200, 200, 350] },
  patient: { mode: "patient", route: "ndjson", groupMs: [100, 200, 200, 5000] },
};

const ordinary = z.strictObject({
  title: z.string(),
  price: z.strictObject({ amount: z.number(), currency: z.string() }),
  available: z.boolean(),
  tags: z.array(z.string()),
  text: z.string(),
});
const small = z.record(z.string(), z.array(z.strictObject({})));

export function contractOf(name, kind) {
  const { mode, groupMs } = workloads[name];
  const value = z.strictObject({ data: kind === "dense" ? small : ordinary });
  return defineContract({
    id: "profile.v1",
    mode,
    input: z.null(),
    base: value.extend({ id: z.string() }),
    groups: Object.fromEntries(names.slice(0, groupMs.length).map((group) => [group, value])),
  });
}
