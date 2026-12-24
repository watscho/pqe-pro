import * as z from "zod";
const allocation = z.strictObject({
  name: z.string().min(1).max(64),
  generations: z.number().int().positive(),
  business: z.number().int().nonnegative(),
  cancel: z.number().int().nonnegative(),
  probe: z.number().int().nonnegative(),
  control: z.number().int().nonnegative(),
});
const server = z.strictObject({
  serverId: z.string().min(1).max(128),
  maxConnections: z.number().int().positive(),
  operationalReserve: z.number().int().positive(),
  allocations: z.array(allocation).min(1).max(16),
});
export type PhysicalBudget = Omit<z.infer<typeof server>, "allocations"> & {
  readonly allocations: readonly z.infer<typeof allocation>[];
};
export function compilePhysicalBudget(raw: PhysicalBudget) {
  const value = server.parse(raw);
  const names = value.allocations.map((entry) => entry.name);
  if (new Set(names).size !== names.length) {
    throw new Error("DUPLICATE_PHYSICAL_ALLOCATION");
  }
  const reserved = value.allocations.reduce(
    (total, entry) =>
      total + entry.generations * (entry.business + entry.cancel + entry.probe + entry.control),
    value.operationalReserve,
  );
  if (reserved > value.maxConnections) {
    throw new Error("PHYSICAL_SERVER_BUDGET_EXHAUSTED");
  }
  return Object.freeze({
    serverId: value.serverId,
    maxConnections: value.maxConnections,
    reserved,
    remaining: value.maxConnections - reserved,
  });
}
export const referenceSourceBudget: Readonly<PhysicalBudget> = Object.freeze({
  serverId: "reference-source",
  maxConnections: 64,
  operationalReserve: 8,
  allocations: Object.freeze([
    Object.freeze({
      name: "workers",
      generations: 4,
      business: 6,
      cancel: 6,
      probe: 1,
      control: 0,
    }),
    Object.freeze({
      name: "controllers",
      generations: 3,
      business: 0,
      cancel: 0,
      probe: 1,
      control: 0,
    }),
  ]),
});
/** Connection replacement after uncertainty is charged alongside each role's two active connections. */
export const referenceControlBudget: Readonly<PhysicalBudget> = Object.freeze({
  serverId: "reference-control-provider",
  maxConnections: 64,
  operationalReserve: 8,
  allocations: Object.freeze([
    Object.freeze({
      name: "controllers",
      generations: 3,
      business: 0,
      cancel: 0,
      probe: 0,
      control: 4,
    }),
    Object.freeze({
      name: "providers",
      generations: 2,
      business: 0,
      cancel: 0,
      probe: 0,
      control: 4,
    }),
  ]),
});
