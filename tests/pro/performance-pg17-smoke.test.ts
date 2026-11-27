import test from "node:test";
import { runPerformance } from "./performance/run.ts";

void test("pg17: frozen smoke reference campaign", { timeout: 180000 }, async () => {
  await runPerformance({ profile: "pg17", mode: "smoke" });
});
