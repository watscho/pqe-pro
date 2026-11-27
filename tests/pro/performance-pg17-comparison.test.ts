import test from "node:test";
import { runPerformance } from "./performance/run.ts";

void test("pg17: frozen comparison reference campaign", { timeout: 1800000 }, async () => {
  await runPerformance({ profile: "pg17", mode: "comparison" });
});
