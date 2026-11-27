import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { FullConfig } from "@playwright/test";
import { z } from "zod";
import { referenceBrowserSession, referenceChromiumLaunchOptions } from "./reference-browser.ts";

let owned:
  { session: Awaited<ReturnType<typeof referenceBrowserSession>>; path: string } | undefined;

/** Reporter onEnd runs after framework teardown and supplies its actual result. */
export async function completeReferenceBrowserE2e(passed: boolean) {
  if (!passed) {
    // A failed framework result cannot prove browser cleanup; preserve any acquired guard.
    return;
  }

  if (!owned) {
    throw new Error("REFERENCE_BROWSER_E2E_OWNER_MISSING");
  }

  const verification = await owned.session.finish();
  await writeFile(owned.path, JSON.stringify(verification, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
}

export default async function browserGlobalSetup(config: FullConfig) {
  for (const project of config.projects) {
    if (
      project.use.browserName === "chromium" &&
      project.use.launchOptions?.executablePath !== referenceChromiumLaunchOptions.executablePath
    ) {
      throw new Error("REFERENCE_BROWSER_PLAYWRIGHT_SELECTION");
    }
  }

  const metadata: unknown = config.metadata;
  const selected = z.object({ referenceBrowserReceiptPath: z.string() }).parse(metadata);
  const path = resolve(selected.referenceBrowserReceiptPath);
  if (
    !path.startsWith(resolve("artifacts/e2e") + "/") ||
    !path.endsWith("/reference-browser.json")
  ) {
    throw new Error("REFERENCE_BROWSER_RECEIPT_PATH");
  }

  await mkdir(dirname(path), { recursive: true });
  if (owned) {
    throw new Error("REFERENCE_BROWSER_E2E_OWNER_DUPLICATE");
  }

  const session = await referenceBrowserSession();
  owned = { session, path };
}
