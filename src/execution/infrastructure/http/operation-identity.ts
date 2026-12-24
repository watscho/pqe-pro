import { createHash } from "node:crypto";
import * as z from "zod";

const preboundHttpIntentSchema = z.strictObject({
  capacityScope: z.literal("local_and_remote"),
  providerId: z.uuid(),
  operationId: z.string().regex(/^[a-f0-9]{64}$/u),
  generation: z.uuid(),
});
export type PreboundHttpIntent = Readonly<z.infer<typeof preboundHttpIntentSchema>>;

/** The durable provider locator is fixed before any business HTTP dispatch. */
export function providerOperationId(generation: string, operationId: string): string {
  return createHash("sha256")
    .update(JSON.stringify([generation, operationId]))
    .digest("hex");
}

export function preboundHttpIntent(
  intent: Readonly<Record<string, string | number>> | undefined,
  generation: string,
  operationId: string,
  allocatedServers: readonly string[],
): PreboundHttpIntent | undefined {
  if (intent?.capacityScope !== "local_and_remote") {
    return undefined;
  }

  const identity = preboundHttpIntentSchema.parse(intent);
  if (
    identity.generation !== generation ||
    identity.operationId !== providerOperationId(generation, operationId) ||
    !allocatedServers.includes(identity.providerId)
  ) {
    throw new Error("HTTP_INTENT_SCOPE_MISMATCH");
  }

  return Object.freeze(identity);
}

export function matchesPreboundHttpIntent(
  expected: PreboundHttpIntent,
  identity: unknown,
): boolean {
  const parsed = preboundHttpIntentSchema.safeParse(identity);
  if (!parsed.success) {
    return false;
  }

  return (
    parsed.data.providerId === expected.providerId &&
    parsed.data.operationId === expected.operationId &&
    parsed.data.generation === expected.generation
  );
}
