import { z } from "zod";

/** Local profile: reservations include live, draining and orphaned generations; no surge slot. */
export const localFleetPlan = Object.freeze({
  version: 1,
  slots: 3,
  businessPerSlot: 6,
  cancelPerSlot: 6,
  probePerSlot: 1,
  coordinator: 1,
  operationsReserve: 8,
  serverConnections: 64,
});
export const applicationNameSchema = z
  .string()
  .regex(/^pqe\.fleet\.[a-f0-9]{6}\.[0-2]\.[a-f0-9]{32}$/u);
export const reservationSchema = z.strictObject({
  slot: z.number().int().min(0).max(2),
  generation: z.uuid(),
  applicationName: applicationNameSchema,
  state: z.enum(["reserved", "running", "draining", "debt"]),
  capacity: z.literal(6),
  pid: z.number().int().positive().nullable(),
  localDebt: z.number().int().min(0).max(6),
  createdAt: z.iso.datetime(),
});
export type FleetReservation = z.infer<typeof reservationSchema>;
export const journalSchema = z
  .strictObject({
    version: z.literal(1),
    fleetId: z.uuid(),
    clusterId: z.uuid(),
    revision: z.number().int().nonnegative(),
    reservations: z.array(reservationSchema).max(3),
  })
  .superRefine((value, ctx) => {
    for (const key of ["slot", "generation", "applicationName"] as const) {
      if (new Set(value.reservations.map((row) => row[key])).size !== value.reservations.length) {
        ctx.addIssue({ code: "custom", message: `Duplicate ${key}` });
      }
    }
    for (const row of value.reservations) {
      if (
        (row.state === "reserved" && row.pid !== null) ||
        (row.state !== "reserved" && row.pid === null)
      ) {
        ctx.addIssue({ code: "custom", message: "Invalid generation owner" });
      }
      const expected = `pqe.fleet.${value.fleetId.replaceAll("-", "").slice(0, 6)}.${row.slot}.${row.generation.replaceAll("-", "")}`;
      if (row.applicationName !== expected) {
        ctx.addIssue({ code: "custom", message: "Generation namespace mismatch" });
      }
    }
  });
export type FleetJournal = z.infer<typeof journalSchema>;
/** Immutable process intent fences file I/O even after its PostgreSQL session is lost. */
export const writerIntentSchema = z.strictObject({
  version: z.literal(1),
  pid: z.number().int().positive(),
  token: z.uuid(),
  fleetId: z.uuid(),
  clusterId: z.uuid(),
  createdAt: z.iso.datetime(),
});
export type WriterIntent = z.infer<typeof writerIntentSchema>;
export const fleetOwnerSchema = z.strictObject({
  version: z.literal(2),
  pid: z.number().int().positive(),
  token: z.uuid(),
  fleetId: z.uuid(),
  clusterId: z.uuid(),
});
export type FleetOwner = z.infer<typeof fleetOwnerSchema>;
export interface FleetConnectionPlan {
  slots: number;
  businessPerSlot: number;
  cancelPerSlot: number;
  probePerSlot: number;
  coordinator: number;
  operationsReserve: number;
  serverConnections: number;
}
export function connectionEnvelope(plan: FleetConnectionPlan = localFleetPlan) {
  if (Object.values(plan).some((value) => !Number.isSafeInteger(value) || value <= 0)) {
    throw new Error("INVALID_FLEET_CONNECTION_BUDGET");
  }
  const authenticated =
    plan.slots * (plan.businessPerSlot + plan.probePerSlot) +
    plan.coordinator +
    plan.operationsReserve;
  const conservative = authenticated + plan.slots * plan.cancelPerSlot;
  if (conservative > plan.serverConnections) {
    throw new Error("UNSAFE_FLEET_CONNECTION_BUDGET");
  }
  return {
    working: plan.slots * plan.businessPerSlot,
    authenticatedIncludingReserve: authenticated,
    conservativeIncludingCancelAndReserve: conservative,
    serverConnections: plan.serverConnections,
  };
}
export function reservedCapacity(journal: FleetJournal): number {
  return journal.reservations.reduce((sum, row) => sum + row.capacity, 0);
}
