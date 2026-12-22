import { mkdir, writeFile } from "node:fs/promises";
import type { FullConfig, FullResult, Reporter, Suite, TestCase } from "@playwright/test/reporter";
import { finish } from "./ci-setup.ts";
import { deliveryCoverage, stockBrowser } from "./ci.ts";

export default class DeliveryReporter implements Reporter {
  private tests: TestCase[] = [];

  onBegin(_config: FullConfig, suite: Suite) {
    this.tests = suite.allTests();
  }

  async onEnd(result: FullResult) {
    const coverage = deliveryCoverage(
      this.tests.map((test) => ({
        browser: test.parent.project()?.name ?? "",
        title: test.title,
        passed:
          test.expectedStatus === "passed" &&
          test.results.length === 1 &&
          test.results[0]?.status === "passed",
      })),
    );
    try {
      // Retain custody after failure or interruption. Publish only counts and mode.
      if (result.status === "passed" && coverage.complete) {
        await finish();
      }
      const status = result.status === "passed" && !coverage.complete ? "failed" : result.status;
      const report = { ...stockBrowser, ...coverage, status };
      await mkdir("artifacts/delivery/e2e", { recursive: true });
      await writeFile("artifacts/delivery/e2e/stock-browser.json", JSON.stringify(report) + "\n");
      console.log(report);
    } catch (error) {
      console.error("Delivery E2E cleanup or reporting failed", error);
      return { status: "failed" as const };
    }
    if (result.status === "passed" && !coverage.complete) {
      console.error("Incomplete Chromium and WebKit delivery coverage");
      return { status: "failed" as const };
    }
  }
}
