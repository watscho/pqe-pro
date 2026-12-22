export const stockBrowser = Object.freeze({
  mode: "stock-playwright",
  referenceBundleVerified: false,
});

/** CI must opt in explicitly. Never inherit a qualification session in this mode. */
export function useStockBrowsers(environment = process.env, platform = process.platform) {
  if (environment.PQE_E2E_BROWSER === undefined) {
    return false;
  }
  if (
    environment.PQE_E2E_BROWSER !== "playwright" ||
    environment.GITHUB_ACTIONS !== "true" ||
    environment.RUNNER_OS !== "Linux" ||
    environment.RUNNER_ENVIRONMENT !== "github-hosted" ||
    platform !== "linux" ||
    Object.hasOwn(environment, "PQE_PRO_QUALIFICATION_SET") ||
    Object.hasOwn(environment, "PQE_REFERENCE_BROWSER_GUARD")
  ) {
    throw new Error("INVALID_DELIVERY_E2E_BROWSER_MODE");
  }
  return true;
}

interface Journey {
  readonly browser: string;
  readonly title: string;
  readonly passed: boolean;
}

/** The two projects must finish the same journeys, exactly once each. */
export function deliveryCoverage(journeys: readonly Journey[]) {
  const chromium = new Set<string>();
  const webkit = new Set<string>();
  for (const { browser, title, passed } of journeys) {
    if (passed && browser === "chromium") {
      chromium.add(title);
    } else if (passed && browser === "webkit") {
      webkit.add(title);
    }
  }
  const complete =
    chromium.size > 0 &&
    chromium.size + webkit.size === journeys.length &&
    chromium.size === webkit.size &&
    [...chromium].every((title) => webkit.has(title));
  return { complete, chromium: chromium.size, webkit: webkit.size, total: journeys.length };
}
