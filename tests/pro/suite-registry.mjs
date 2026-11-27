const components = {
  native: ["tests/pro/postgres.test.ts", "tests/pro/source-clock.test.ts"],
  "source-clock": ["tests/pro/source-clock.test.ts"],
  "durable-wal-baseline": ["tests/pro/durable-wal-baseline.test.ts"],
  "postgres-races": ["tests/pro/postgres-races.test.ts"],
  "quiet-audit-conformance": ["tests/pro/quiet-audit-conformance.test.ts"],
  "control-v6-native": ["tests/pro/control-v6-native.test.ts"],
  "fingerprint-window": ["tests/pro/native-fingerprint-window.test.ts"],
  "control-lookup-settlement": [
    "tests/pro/native-fingerprint-window.test.ts",
    "tests/pro/control-lookup-settlement.test.ts",
  ],
  coordination: ["tests/pro/coordination.test.ts"],
  domains: ["tests/pro/domains.test.ts"],
  http: ["tests/pro/http.test.ts", "tests/pro/control-budget-http.test.ts"],
  provider: [
    "tests/pro/provider.test.ts",
    "tests/pro/provider-completion.test.ts",
    "tests/pro/provider-cancellation.test.ts",
  ],
  "cleanup-authority": ["tests/pro/cleanup-authority-native.test.ts"],
  "application-core": [
    "tests/pro/application.test.ts",
    "tests/pro/optional-admission-native.test.ts",
  ],
  application: [
    "tests/pro/application.test.ts",
    "tests/pro/metrics-summary-native.test.ts",
    "tests/pro/optional-admission-native.test.ts",
  ],
  "optional-admission": ["tests/pro/optional-admission-native.test.ts"],
  "metrics-summary": ["tests/pro/metrics-summary-native.test.ts"],
  browser: ["tests/pro/browser.test.ts"],
  boundary: ["tests/pro/boundary.test.ts"],
  control: ["tests/pro/control-runtime.test.ts"],
  "control-pool": ["tests/pro/control-pool.test.ts"],
  ssr: ["tests/pro/domains.test.ts", "tests/pro/native-ssr.test.ts"],
  startup: ["tests/pro/startup.test.ts"],
  "startup-witness": ["tests/pro/startup-witness.test.ts"],
  "startup-connection-timing": ["tests/pro/startup-connection-timing.test.ts"],
  "performance-pg17-control-witness": ["tests/pro/performance-pg17-control-witness.test.ts"],
  "fleet-control": ["tests/pro/fleet-control.test.ts"],
  metrics: ["tests/pro/metrics.test.ts"],
  "mass-cancellation": ["tests/pro/mass-cancellation.test.ts"],
  "feature-containment": ["tests/pro/feature-containment.test.ts"],
  backpressure: ["tests/pro/backpressure.test.ts"],
  "control-acknowledgement": ["tests/pro/control-acknowledgement.test.ts"],
  "destructive-cutoff": ["tests/pro/destructive-cutoff.test.ts"],
  "image-conformance": [
    "tests/pro/image-conformance.test.ts",
    "tests/pro/cleanup-authority-native.test.ts",
  ],
  "browser-trust": ["tests/pro/browser-trust.test.ts"],
  "postgres-interruption-terminal": ["tests/pro/postgres-interruption.test.ts"],
  distributed: [
    "tests/pro/fleet-control.test.ts",
    "tests/pro/control-acknowledgement.test.ts",
    "tests/pro/destructive-cutoff.test.ts",
    "tests/pro/mass-cancellation.test.ts",
  ],
};
const performance = Object.fromEntries(
  ["pg17", "pg18"].flatMap((profile) =>
    ["smoke", "comparison", "stress", "skew", "soak"].map((mode) => {
      const selector = `performance-${profile}-${mode}`;
      return [selector, [`tests/pro/${selector}.test.ts`]];
    }),
  ),
);

/** Pure inventory shared by the runner and verifier; importing it starts no infrastructure work. */
export const suites = Object.freeze(
  Object.fromEntries(
    Object.entries({ ...components, ...performance }).map(([name, paths]) => [
      name,
      Object.freeze(paths),
    ]),
  ),
);
