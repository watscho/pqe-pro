import assert from "node:assert/strict";
import { z } from "zod";
import type { RuntimeBinding } from "../../src/execution/application/distributed-ports.ts";
import type { RuntimeArtifact } from "./runtime-artifacts.ts";

export const providerTransportSchema = z.enum(["host", "owned_bridge"]);
export type ProviderTransport = z.infer<typeof providerTransportSchema>;

/** A legacy host route is selectable only by the non-release A/B diagnostic. */
export function resolveWorkerProviderTransport(mode: string, value: unknown): ProviderTransport {
  if (value === undefined) {
    return "owned_bridge";
  }

  if (mode !== "control-witness") {
    throw new Error("PROVIDER_TRANSPORT_OVERRIDE_REQUIRES_CONTROL_WITNESS");
  }

  return providerTransportSchema.parse(value);
}

/** Resolve only the exact live provider on this daemon's default bridge; never fall back. */
export function ownedProviderWorkerEndpoint(
  raw: unknown,
  binding: RuntimeBinding,
  artifact: RuntimeArtifact,
  runtimeId: string,
): string {
  assert.equal(binding.runtimeId, runtimeId, "OWNED_PROVIDER_RUNTIME_MISMATCH");
  assert.equal(binding.artifactHash, artifact.artifactHash, "OWNED_PROVIDER_ARTIFACT_MISMATCH");

  const provider = z
    .object({
      Id: z.literal(binding.containerId),
      Image: z.literal(artifact.image),
      Config: z.object({
        Labels: z.object({
          "org.pqe.project": z.literal("progressive-query-engine"),
          "org.pqe.role": z.literal("pro-worker"),
          "org.pqe.generation": z.literal(binding.generation),
          "org.pqe.artifact": z.literal(artifact.artifactHash),
        }),
      }),
      State: z.object({ Running: z.literal(true) }),
      NetworkSettings: z.object({
        Networks: z.strictObject({ bridge: z.object({ IPAddress: z.ipv4() }) }),
      }),
    })
    .parse(raw);

  return `https://${provider.NetworkSettings.Networks.bridge.IPAddress}:4433`;
}
