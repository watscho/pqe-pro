import assert from "node:assert/strict";
import {
  compilePhysicalBudget,
  referenceControlBudget,
  referenceSourceBudget,
} from "@pqe-pro/coordination";
for (const profile of [referenceControlBudget, referenceSourceBudget]) {
  const { reserved, remaining, maxConnections } = compilePhysicalBudget(profile);
  assert.equal(reserved + remaining, maxConnections);
  console.log({ reserved, remaining, maxConnections });
}
