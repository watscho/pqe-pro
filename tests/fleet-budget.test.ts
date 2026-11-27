import test from "node:test";
import assert from "node:assert/strict";
import {
  connectionEnvelope,
  journalSchema,
  localFleetPlan,
  reservedCapacity,
} from "../src/execution/domain/fleet.ts";

void test("three-generation connection budget counts business probes cancel transports and reserves", () => {
  assert.deepEqual(connectionEnvelope(), {
    working: 18,
    authenticatedIncludingReserve: 30,
    conservativeIncludingCancelAndReserve: 48,
    serverConnections: 64,
  });
  assert.throws(
    () => connectionEnvelope({ ...localFleetPlan, businessPerSlot: 20, cancelPerSlot: 20 }),
    /UNSAFE_FLEET_CONNECTION_BUDGET/u,
  );
});
void test("orphan and draining generations retain their full reservation after journal reload", () => {
  const source = {
    version: 1,
    fleetId: "20000000-0000-4000-8000-000000000001",
    clusterId: "10000000-0000-4000-8000-000000000001",
    revision: 8,
    reservations: [
      {
        slot: 0,
        generation: "30000000-0000-4000-8000-000000000001",
        applicationName: "pqe.fleet.200000.0.30000000000040008000000000000001",
        state: "debt",
        capacity: 6,
        pid: 123,
        localDebt: 1,
        createdAt: "2026-10-26T00:00:00.000Z",
      },
      {
        slot: 1,
        generation: "40000000-0000-4000-8000-000000000001",
        applicationName: "pqe.fleet.200000.1.40000000000040008000000000000001",
        state: "draining",
        capacity: 6,
        pid: 124,
        localDebt: 0,
        createdAt: "2026-10-26T00:00:00.000Z",
      },
    ],
  };
  const journal = journalSchema.parse(JSON.parse(JSON.stringify(source)));
  assert.equal(reservedCapacity(journal), 12);
  assert.throws(() =>
    journalSchema.parse({
      ...source,
      reservations: [source.reservations[0], source.reservations[0]],
    }),
  );
});
