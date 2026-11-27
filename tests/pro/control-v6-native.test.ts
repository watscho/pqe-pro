import test from "node:test";
import {
  assertControlV6NativeRunner,
  captureControlV6SourceFreeze,
} from "./control-v6-native-guards.ts";
import { runGuardedControlV6Native } from "./control-v6-native-fixture.ts";

for (const profile of ["pg17", "pg18"] as const) {
  void test(
    `${profile}: native v8 scoped locks, atomic outcomes and bounded source ownership`,
    { concurrency: false, timeout: 180000 },
    async (t) => {
      await assertControlV6NativeRunner();
      const sourceFreeze = await captureControlV6SourceFreeze();
      const target = profile === "pg17" ? "control-pg17" : "pg18-control-only";
      const result = await runGuardedControlV6Native(t, target, sourceFreeze);
      t.diagnostic(JSON.stringify({ profile, sourceSha256: sourceFreeze.sha256, ...result }));
    },
  );
}
