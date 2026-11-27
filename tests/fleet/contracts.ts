import { z } from "zod";
import { reservationSchema } from "../../src/execution/domain/fleet.ts";
import { labStatusSchema } from "../../src/protocol/lab.ts";

export const requestSchema = z.strictObject({
  id: z.number().int().nonnegative(),
  action: z.string().max(32),
  data: z.unknown().optional(),
});
export const envelopeSchema = z.strictObject({
  type: z.enum(["boot", "ready", "reply", "event", "closed"]),
  id: z.number().int().nonnegative().optional(),
  ok: z.boolean().optional(),
  data: z.unknown().optional(),
  code: z.string().max(150).optional(),
});
export type Envelope = z.infer<typeof envelopeSchema>;
export const workerBootSchema = z.strictObject({
  reservation: reservationSchema,
  port: z.union([z.literal(9681), z.literal(9691), z.literal(9701)]),
  drainMs: z.number().int().min(0).max(1500),
});
export const workerSnapshotSchema = z.strictObject({
  status: labStatusSchema,
  ownedRequests: z.number().int().nonnegative(),
  draining: z.boolean(),
  cancelTransports: z.strictObject({
    active: z.number().int().nonnegative(),
    peak: z.number().int().nonnegative(),
  }),
  waveActive: z.boolean(),
  warnings: z.number().int().nonnegative(),
  unhandled: z.number().int().nonnegative(),
});
