import test from "node:test";
import { runPerformance } from "./performance/run.ts";
import { parseControlWitnessDuration } from "./performance/model.ts";

const duration = parseControlWitnessDuration(process.env.PQE_PRO_CONTROL_WITNESS_SECONDS);

void test(
  "pg17: bounded nominal control witness; never release or soak evidence",
  { timeout: duration * 1000 + 120000 },
  async () => {
    await runPerformance({
      profile: "pg17",
      mode: "control-witness",
      controlWitnessDuration: duration,
    });
  },
);
