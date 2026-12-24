import * as z from "zod";
import { CooperativeProvider } from "./application/provider.ts";
import {
  PostgresProviderStore,
  providerStoreConfigSchema,
} from "./infrastructure/postgres-store.ts";
import { ProviderServer } from "./presentation/node/server.ts";
import { PublicRuntimeReceiptVerifier } from "../execution/infrastructure/coordination/runtime-receipt.ts";
import { systemClock } from "../execution/infrastructure/clock.ts";
import { commandHash } from "../execution/infrastructure/coordination/command-hash.ts";
import type { CooperativeBusiness } from "./application/ports.ts";
const receiptSchema = z.strictObject({
  generation: z.uuid(),
  runtimeId: z.string().min(1).max(128),
  containerId: z.string().regex(/^[a-f0-9]{64}$/u),
  artifactHash: z.string().regex(/^[a-f0-9]{64}$/u),
  action: z.literal("fenced"),
  proof: z.string().max(4096),
});

export const httpProviderConfigSchema = z.strictObject({
  store: providerStoreConfigSchema,
  receiptVerification: z.strictObject({
    publicKey: z.string().min(64).max(4096),
    artifacts: z
      .array(
        z.strictObject({
          hash: z.string().regex(/^[a-f0-9]{64}$/u),
          image: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
        }),
      )
      .min(1)
      .max(16),
  }),
  credential: z.string().min(32).max(256),
  tls: z.strictObject({ cert: z.string().min(64).max(32768), key: z.string().min(64).max(32768) }),
  listen: z.strictObject({
    host: z.string().min(1).max(253),
    port: z.number().int().min(1).max(65535),
  }),
  conformanceDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  recoveryProof: receiptSchema.optional(),
});
export type HttpProviderConfig = z.infer<typeof httpProviderConfigSchema>;

export function createProviderHost(config: HttpProviderConfig, business: CooperativeBusiness) {
  const artifacts = new Map(
    config.receiptVerification.artifacts.map((entry) => [entry.hash, entry.image]),
  );
  if (artifacts.size !== config.receiptVerification.artifacts.length) {
    throw new Error("DUPLICATE_PROVIDER_CONFIGURATION_ID");
  }
  const verifier = new PublicRuntimeReceiptVerifier(
    config.receiptVerification.publicKey,
    artifacts,
  );
  const store = new PostgresProviderStore(config.store, verifier);
  const provider = new CooperativeProvider({
    store,
    business,
    clock: systemClock,
    now: Date.now,
    hash: (input) => commandHash("provider", input),
    maxDurationMs: 1000,
    guardMs: 100,
    conformanceDigest: config.conformanceDigest,
  });
  const server = new ProviderServer(provider, systemClock, config.tls, config.credential);
  return { store, provider, server };
}
