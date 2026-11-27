import { readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import type { ProviderStatus } from "../../src/reference-provider/domain/model.ts";
import { PostgresProviderStore } from "../../src/reference-provider/infrastructure/postgres-store.ts";
import { CooperativeProvider } from "../../src/reference-provider/application/provider.ts";
import { deliveryBusiness } from "../../src/reference-provider/application/delivery-business.ts";
import { ProviderServer } from "../../src/reference-provider/presentation/node/server.ts";
import { PublicRuntimeReceiptVerifier } from "../../src/execution/infrastructure/coordination/runtime-receipt.ts";
import { systemClock } from "../../src/execution/infrastructure/resources.ts";
import { commandHash } from "../../src/execution/infrastructure/coordination/command-hash.ts";
import { providerStartupDiagnostic } from "../../src/shared/infrastructure/startup-diagnostic.ts";
const profile = z
  .strictObject({
    store: z.unknown(),
    publicKey: z.string(),
    image: z.string(),
    artifactHash: z.string(),
    recoveryArtifacts: z
      .array(
        z.strictObject({
          hash: z.string().regex(/^[a-f0-9]{64}$/u),
          image: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
        }),
      )
      .max(3)
      .default([]),
    credential: z.string(),
    cert: z.string(),
    key: z.string(),
    digest: z.string(),
    blockProductId: z.string().optional(),
    releaseBarrier: z.boolean().default(false),
    cancellationBarrier: z.boolean().default(false),
    destinations: z
      .array(
        z.tuple([
          z.string(),
          z.strictObject({
            version: z.string(),
            days: z.number(),
            feeMinor: z.string(),
            currency: z.string(),
          }),
        ]),
      )
      .max(128),
    recoveryProof: z.unknown().optional(),
    additionalRecoveryProofs: z.array(z.unknown()).max(3).default([]),
  })
  .parse(JSON.parse(await readFile(process.argv[2] ?? "/private/config.json", "utf8")));
const ownerReceipt = z.strictObject({
  generation: z.uuid(),
  runtimeId: z.string(),
  containerId: z.string(),
  artifactHash: z.string(),
  action: z.enum(["fenced", "quiescent"]),
  proof: z.string(),
});
const { providerStoreConfigSchema } =
  await import("../../src/reference-provider/infrastructure/postgres-store.ts");
const config = providerStoreConfigSchema.parse(profile.store);
const verifier = new PublicRuntimeReceiptVerifier(
  profile.publicKey,
  new Map([
    [profile.artifactHash, profile.image],
    ...profile.recoveryArtifacts.map((entry) => [entry.hash, entry.image] as const),
  ]),
);
class ObservedProviderStore extends PostgresProviderStore {
  override async status(operationId: string): Promise<ProviderStatus> {
    const status = await super.status(operationId);
    if (profile.cancellationBarrier && status.state !== "settled") {
      await writeFile("/signals/status-observed", "observed\n", { flag: "wx", mode: 0o600 }).catch(
        (error: unknown) => {
          if (!(error instanceof Error) || Reflect.get(error, "code") !== "EEXIST") {
            throw error;
          }
        },
      );
    }

    return status;
  }
}
const store = new ObservedProviderStore(config, verifier);
const business = deliveryBusiness({
  clock: systemClock,
  computationMs: profile.releaseBarrier ? 0 : 600,
  destinations: new Map(profile.destinations),
});
const recovery =
  profile.recoveryProof === undefined ? undefined : ownerReceipt.parse(profile.recoveryProof);
let startupStage: "store_verify" | "store_claim" | "store_reconcile" = "store_verify";
try {
  await store.verify();
  startupStage = "store_claim";
  await store.claim(recovery);
  startupStage = "store_reconcile";
  if (recovery) {
    await store.reconcile(recovery);
  }
  for (const rawReceipt of profile.additionalRecoveryProofs) {
    await store.reconcile(ownerReceipt.parse(rawReceipt));
  }
} catch (error) {
  process.stderr.write(JSON.stringify(providerStartupDiagnostic(startupStage, error)) + "\n");
  await store.close().catch(() => undefined);
  throw new Error("QUALIFICATION_PROVIDER_STARTUP_FAILED", { cause: error });
}
const provider = new CooperativeProvider({
  store,
  clock: systemClock,
  now: Date.now,
  hash: (input) => commandHash("provider", input),
  maxDurationMs: 1000,
  guardMs: 100,
  conformanceDigest: profile.digest,
  business: {
    scope: "runtime_owned",
    async execute(input, context) {
      const ids = z.object({ product_ids: z.array(z.string()) }).parse(input).product_ids;
      if (profile.blockProductId && ids.includes(profile.blockProductId)) {
        // Qualification-only latch; the production provider has no fault controls.
        const marker = profile.releaseBarrier ? `entered-${randomUUID()}` : "entered";
        await writeFile(`/signals/${marker}`, "entered\n", { flag: "wx", mode: 0o600 });

        if (profile.cancellationBarrier) {
          await new Promise<void>((resolve) => {
            if (context.signal.aborted) {
              resolve();
            } else {
              context.signal.addEventListener("abort", () => resolve(), { once: true });
            }
          });
          await writeFile("/signals/cancel-observed", "observed\n", { flag: "wx", mode: 0o600 });
          while ((await readFile("/signals/release", "utf8").catch(() => "")) !== "release\n") {
            await setTimeout(5);
          }
          throw new Error("QUALIFICATION_CANCELLED_AFTER_INDEPENDENT_STATUS_PROBE");
        }

        if (profile.releaseBarrier) {
          while ((await readFile("/signals/release", "utf8").catch(() => "")) !== "release\n") {
            await setTimeout(5, undefined, { signal: context.signal });
          }
        } else {
          await new Promise<never>((_resolve, reject) => {
            const abort = () => {
              context.signal.removeEventListener("abort", abort);
              reject(new Error("BARRIER_CANCELLED"));
            };

            if (context.signal.aborted) {
              abort();
            } else {
              context.signal.addEventListener("abort", abort, { once: true });
            }
          });
        }
      }
      return await business.execute(input, context);
    },
  },
});
const server = new ProviderServer(
  provider,
  systemClock,
  { cert: profile.cert, key: profile.key },
  profile.credential,
);
await server.listen("0.0.0.0", 4433);
let closing: Promise<void> | undefined;
const close = () => {
  closing ??= (async () => {
    await server.close();
    await store.close();
  })().catch(() => {
    process.exitCode = 2;
  });
};
process.on("SIGTERM", close);
process.on("SIGINT", close);
process.stdout.write(
  JSON.stringify({
    ready: true,
    providerId: config.providerId,
    generation: config.owner.generation,
  }) + "\n",
);
