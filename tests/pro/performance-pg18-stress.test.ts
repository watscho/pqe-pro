import test from "node:test";
import { runPerformance } from "./performance/run.ts";

void test("pg18: frozen stress reference campaign", { timeout: 1800000 }, async () => {
  await runPerformance({ profile: "pg18", mode: "stress" });
});
