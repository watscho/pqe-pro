import { z } from "zod";

/** Only this locally built artifact is eligible; stock Chromium retains its separate status. */
export const referenceBrowser = Object.freeze({
  label: "pqe-local-chromium-goaway-f842f52e",
  browserVersion: "156.0.8078.4",
  revision: "f842f52ef39fd97b449eb27cff414bf05a98ddce",
  patchSha256: "38edc3989b29fbaf37d4eab727e1f864cd895cb68a2e204ff6fb642adfc5c895",
  buildInputsSha256: "a80ecb3d106c5a0103dd5191593868f309c3409e1de2a07a24242d28e61a05d0",
  sealSha256: "6fd2483fdcfb34dc7345827ced1212ab81de9c0f18a693ccf5c14b660c9b7bd7",
  inventorySha256: "501d3834b821e9ec73b0ff56fa1e820645541b7d61622ae570b0990dd426216f",
  executableSha256: "a8fc620e9697396cf52e71d540896577079f15f1a6bd6bc4d67d05dddd389f89",
  causalResultSha256: "b1d331f9725c281f6859ace1b255ed61dcafb7931ed57bcc0636c343d7ec11b2",
  causalReviewSha256: "5d5fda3018c0fd55039c9fee94dfb0cbd86eed111b373fe9887d875721377cc5",
} as const);

export const referenceBrowserSchema = z.strictObject({
  label: z.literal(referenceBrowser.label),
  browserVersion: z.literal(referenceBrowser.browserVersion),
  revision: z.literal(referenceBrowser.revision),
  patchSha256: z.literal(referenceBrowser.patchSha256),
  buildInputsSha256: z.literal(referenceBrowser.buildInputsSha256),
  sealSha256: z.literal(referenceBrowser.sealSha256),
  inventorySha256: z.literal(referenceBrowser.inventorySha256),
  executableSha256: z.literal(referenceBrowser.executableSha256),
  causalResultSha256: z.literal(referenceBrowser.causalResultSha256),
  causalReviewSha256: z.literal(referenceBrowser.causalReviewSha256),
});
export type ReferenceBrowser = z.infer<typeof referenceBrowserSchema>;

export const browserVerificationSchema = z.strictObject({
  version: z.literal(1),
  runId: z.uuid(),
  phase: z.enum(["before", "after"]),
  startedAt: z.iso.datetime(),
  completedAt: z.iso.datetime(),
  artifact: referenceBrowserSchema,
  wholeBundleVerified: z.literal(true),
});
export type BrowserVerification = z.infer<typeof browserVerificationSchema>;

/** The expected token comes from the acquiring parent, never from the pre-existing lock. */
export function requireReferenceBrowserGuardToken(actual: string, expected: string | undefined) {
  if (expected === undefined || actual !== expected) {
    throw new Error("REFERENCE_BROWSER_GUARD_TOKEN_MISMATCH");
  }
}

export function validateBrowserVerificationPair(before: unknown, after: unknown, runId: string) {
  const first = browserVerificationSchema.parse(before);
  const last = browserVerificationSchema.parse(after);

  if (
    first.runId !== runId ||
    last.runId !== runId ||
    first.phase !== "before" ||
    last.phase !== "after" ||
    Date.parse(first.startedAt) > Date.parse(first.completedAt) ||
    Date.parse(first.completedAt) > Date.parse(last.startedAt) ||
    Date.parse(last.startedAt) > Date.parse(last.completedAt)
  ) {
    throw new Error("REFERENCE_BROWSER_VERIFICATION_ORDER");
  }

  return { before: first, after: last };
}

export const performanceBrowserProfileSchema = z.strictObject({
  type: z.literal("browser_profile"),
  browserVersion: z.literal(referenceBrowser.browserVersion),
  artifact: referenceBrowserSchema,
  proxyProtocol: z.strictObject({
    browser: z.literal("h2"),
    upstream: z.literal("http/1.1"),
    maximumConcurrentStreams: z.literal(128),
  }),
  measurement: z.literal("browser_dom_commit"),
  tlsBypass: z.literal(false),
});

export function requiresReferenceBrowser(suite: string) {
  return (
    ["browser", "browser-trust", "image-conformance", "ssr"].includes(suite) ||
    /^performance-(?:pg17|pg18)-/u.test(suite)
  );
}

export function browserArtifactFor(name: string, version: string): ReferenceBrowser | null {
  if (name !== "chromium") {
    return null;
  }

  if (version !== referenceBrowser.browserVersion) {
    throw new Error("REFERENCE_BROWSER_VERSION_MISMATCH");
  }

  return referenceBrowser;
}
