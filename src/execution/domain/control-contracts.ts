import * as z from "zod";
export const operationReceiptSchema = z.strictObject({
  generation: z.uuid(),
  operationId: z.string().min(1).max(256),
  sourceId: z.string().min(1).max(128),
});
export const resourceIdentitySchema = z
  .record(z.string().min(1).max(64), z.union([z.string().max(256), z.number().int()]))
  .refine(
    (identity) => !(Object.hasOwn(identity, "serverId") && Object.hasOwn(identity, "providerId")),
    {
      message: "A resource identity cannot name both a server and a provider",
    },
  );
export const operationIntentSchema = operationReceiptSchema.extend({
  intent: resourceIdentitySchema.optional(),
});
export const registeredOperationIntentSchema = operationReceiptSchema.extend({
  identity: resourceIdentitySchema,
});
export const runtimeBootSchema = z.strictObject({
  generation: z.uuid(),
  runtimeId: z.string().min(1).max(128),
  containerId: z.string().regex(/^[a-f0-9]{64}$/u),
  artifactHash: z.string().regex(/^[a-f0-9]{64}$/u),
  bootId: z.uuid(),
});
export const workerGrantSchema = runtimeBootSchema.extend({
  allocations: z
    .array(z.strictObject({ serverId: z.uuid(), units: z.number().int().positive().max(64) }))
    .min(1)
    .max(8),
});
export type WorkerGrant = z.infer<typeof workerGrantSchema>;
export const settlementSchema = z.strictObject({
  state: z.enum(["settled", "debt"]),
  unknownRemoteOutcomes: z.number().int().min(0).max(1),
  resourceIdentity: resourceIdentitySchema.optional(),
});
export const controlCommandSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("boot"), commandId: z.uuid(), body: runtimeBootSchema }),
  z.strictObject({ kind: z.literal("begin"), commandId: z.uuid(), body: operationIntentSchema }),
  z.strictObject({
    kind: z.literal("begin_registered"),
    commandId: z.uuid(),
    body: registeredOperationIntentSchema,
  }),
  z.strictObject({
    kind: z.literal("acquired"),
    commandId: z.uuid(),
    body: z.strictObject({ receipt: operationReceiptSchema, identity: resourceIdentitySchema }),
  }),
  z.strictObject({
    kind: z.literal("settle"),
    commandId: z.uuid(),
    body: z.strictObject({ receipt: operationReceiptSchema, report: settlementSchema }),
  }),
]);
export type ControlCommand = z.infer<typeof controlCommandSchema>;
export const outcomeLookupSchema = z.strictObject({
  generation: z.uuid(),
  commandId: z.uuid(),
  hash: z.string().regex(/^[a-f0-9]{64}$/u),
  requiresActive: z.boolean(),
});

export type OutcomeLookup = z.infer<typeof outcomeLookupSchema>;
