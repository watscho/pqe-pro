import test from "node:test";
import { runPerformance } from "./performance/run.ts";

void test("pg18: frozen smoke reference campaign", { timeout: 180000 }, async () => {
  await runPerformance({ profile: "pg18", mode: "smoke" });
});
