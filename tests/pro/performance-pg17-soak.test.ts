import test from "node:test";
import { runPerformance } from "./performance/run.ts";

void test("pg17: frozen soak reference campaign", { timeout: 7800000 }, async () => {
  await runPerformance({ profile: "pg17", mode: "soak" });
});
