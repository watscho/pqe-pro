import type { FullResult, Reporter } from "@playwright/test/reporter";
import { completeReferenceBrowserE2e } from "./browser-global-setup.ts";

/** Failed or interrupted workers retain custody even when global teardown was invoked. */
export default class ReferenceBrowserReporter implements Reporter {
  async onEnd(result: FullResult) {
    await completeReferenceBrowserE2e(result.status === "passed");
  }
}
