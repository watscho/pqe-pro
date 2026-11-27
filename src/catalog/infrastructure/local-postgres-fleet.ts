import { randomUUID } from "node:crypto";
import { mkdir, open, rename } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { z } from "zod";
import { postgresConfigSchema, type PostgresConfig } from "./postgres-config.ts";
import {
  applicationNameSchema,
  connectionEnvelope,
  journalSchema,
  localFleetPlan,
  reservationSchema,
  reservedCapacity,
  type FleetJournal,
  type FleetReservation,
} from "../../execution/domain/fleet.ts";
import {
  LocalFleetOwnership,
  privateJson,
  processAbsent,
  syncDirectory,
  type FleetOpenOptions,
} from "./local-fleet-ownership.ts";

/** Single-host, single-owner journal. Production distributed fencing is outside this adapter. */
export function canonicalFleetJournal(config: PostgresConfig): string {
  return resolve(".runtime/fleet", postgresConfigSchema.parse(config).clusterId, "journal.json");
}
export class LocalPostgresFleet {
  #ownership: LocalFleetOwnership;
  #file: string;
  #journal: FleetJournal;
  #closed = false;
  #failed = false;
  #closing = false;
  #closePromise: Promise<void> | undefined;
  #tail: Promise<unknown> = Promise.resolve();
  #options: FleetOpenOptions;
  private constructor(
    ownership: LocalFleetOwnership,
    file: string,
    journal: FleetJournal,
    options: FleetOpenOptions,
  ) {
    this.#ownership = ownership;
    this.#file = file;
    this.#journal = journal;
    this.#options = options;
  }
  static async open(
    config: PostgresConfig,
    file: string,
    fleetId: string,
    initialize = false,
    options: FleetOpenOptions = {},
  ): Promise<LocalPostgresFleet> {
    postgresConfigSchema.parse(config);
    z.uuid().parse(fleetId);
    connectionEnvelope();
    const path = resolve(file);
    if (path !== canonicalFleetJournal(config)) {
      throw new Error("FLEET_JOURNAL_PATH_REJECTED");
    }
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const ownership = await LocalFleetOwnership.acquire(config, path, fleetId, options);
    try {
      let journal: FleetJournal;
      let created = false;
      try {
        journal = journalSchema.parse(await privateJson(path));
      } catch (error) {
        if (Reflect.get(Object(error), "code") !== "ENOENT") {
          throw error;
        }
        if (!initialize || ownership.hadPreviousOwner) {
          throw new Error("FLEET_JOURNAL_MISSING", { cause: error });
        }
        journal = journalSchema.parse({
          version: 1,
          fleetId,
          clusterId: config.clusterId,
          revision: 0,
          reservations: [],
        });
        created = true;
      }
      if (journal.fleetId !== fleetId || journal.clusterId !== config.clusterId) {
        throw new Error("FLEET_JOURNAL_IDENTITY_MISMATCH");
      }
      const instance = new LocalPostgresFleet(ownership, path, journal, options);
      if (created) {
        await instance.persist(journal);
      }
      await ownership.publishOwner();
      return instance;
    } catch (error) {
      await ownership.close().catch(() => {
        /* Explicit no-op: this callback has no owned work. */
      });
      throw error;
    }
  }
  snapshot() {
    return journalSchema.parse(this.#journal);
  }
  ownership() {
    return this.#ownership.diagnostics();
  }
  async observe() {
    return this.serialized(() => Promise.resolve(this.snapshot()));
  }
  private async serialized<T>(action: () => Promise<T>): Promise<T> {
    if (this.#closing || this.#closed || this.#failed) {
      return Promise.reject(new Error("FLEET_COORDINATOR_UNAVAILABLE"));
    }
    const work = this.#tail.then(async () => {
      if (this.#closed || this.#failed) {
        throw new Error("FLEET_COORDINATOR_UNAVAILABLE");
      }
      await this.#ownership.assertCurrent();
      return action();
    });
    this.#tail = work.catch(() => {
      /* Explicit no-op: this callback has no owned work. */
    });
    return work;
  }
  private async persist(next: FleetJournal): Promise<void> {
    try {
      await this.#ownership.assertCurrent();
      const checked = journalSchema.parse(next);
      const temporary = this.#file + ".next-" + this.#ownership.token;
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify(checked, null, 2) + "\n");
        await file.sync();
      } finally {
        await file.close();
      }
      await this.#options.checkpoint?.("journal_synced");
      await this.#ownership.assertCurrent();
      await rename(temporary, this.#file);
      await syncDirectory(dirname(this.#file));
      await this.#options.checkpoint?.("journal_renamed");
      await this.#ownership.assertCurrent();
      this.#journal = checked;
    } catch (error) {
      // A write may have committed without acknowledgement; never continue from the old cache.
      this.#failed = true;
      throw error;
    }
  }
  reserve(slot: number): Promise<FleetReservation> {
    return this.serialized(async () => {
      if (!Number.isInteger(slot) || slot < 0 || slot >= localFleetPlan.slots) {
        throw new Error("FLEET_SLOT_INVALID");
      }
      if (
        this.#journal.reservations.some((row) => row.slot === slot) ||
        reservedCapacity(this.#journal) >= connectionEnvelope().working
      ) {
        throw new Error("FLEET_SLOT_OCCUPIED");
      }
      const generation = randomUUID();
      const row = reservationSchema.parse({
        slot,
        generation,
        applicationName: `pqe.fleet.${this.#journal.fleetId.replaceAll("-", "").slice(0, 6)}.${slot}.${generation.replaceAll("-", "")}`,
        state: "reserved",
        capacity: 6,
        pid: null,
        localDebt: 0,
        createdAt: new Date().toISOString(),
      });
      await this.persist({
        ...this.#journal,
        revision: this.#journal.revision + 1,
        reservations: [...this.#journal.reservations, row],
      });
      return row;
    });
  }
  transition(
    generation: string,
    action: "claim" | "drain" | "noteDebt" | "exited",
    value = 0,
  ): Promise<FleetReservation> {
    return this.serialized(async () => {
      const old = this.#journal.reservations.find((row) => row.generation === generation);
      if (!old) {
        throw new Error("FLEET_GENERATION_UNKNOWN");
      }
      let row = old;
      if (action === "claim") {
        if (
          old.state !== "reserved" ||
          old.pid !== null ||
          !Number.isInteger(value) ||
          value <= 0
        ) {
          throw new Error("FLEET_GENERATION_ALREADY_CLAIMED");
        }
        process.kill(value, 0);
        row = { ...old, state: "running", pid: value };
      } else if (action === "drain") {
        if (old.state !== "running") {
          throw new Error("FLEET_GENERATION_NOT_RUNNING");
        }
        row = { ...old, state: "draining" };
      } else if (action === "noteDebt") {
        if (!Number.isInteger(value) || value < 0 || value > old.capacity) {
          throw new Error("FLEET_DEBT_INVALID");
        }
        row = { ...old, localDebt: value };
      } else {
        if (old.pid === null) {
          throw new Error("FLEET_GENERATION_NOT_CLAIMED");
        }
        if (!processAbsent(old.pid)) {
          throw new Error("FLEET_WORKER_STILL_ALIVE");
        }
        row = { ...old, state: "debt" };
      }
      await this.persist({
        ...this.#journal,
        revision: this.#journal.revision + 1,
        reservations: this.#journal.reservations.map((item) =>
          item.generation === generation ? row : item,
        ),
      });
      return row;
    });
  }
  reconcile(generation: string): Promise<boolean> {
    return this.serialized(async () => {
      const row = this.#journal.reservations.find((item) => item.generation === generation);
      if (!row) {
        throw new Error("FLEET_GENERATION_UNKNOWN");
      }
      if (row.state !== "debt") {
        throw new Error("FLEET_GENERATION_NOT_EXITED");
      }
      applicationNameSchema.parse(row.applicationName);
      const observed = await this.#ownership.client.query<{ present: boolean }>(
        "SELECT EXISTS(SELECT FROM pg_stat_activity WHERE usename=current_user AND datname=current_database() AND application_name=ANY($1::text[])) AS present",
        [[row.applicationName, row.applicationName + ".settlement"]],
      );
      if (observed.rows[0]?.present !== false) {
        return false;
      }
      await this.persist({
        ...this.#journal,
        revision: this.#journal.revision + 1,
        reservations: this.#journal.reservations.filter((item) => item.generation !== generation),
      });
      return true;
    });
  }
  abandon(generation: string): Promise<boolean> {
    return this.serialized(async () => {
      const row = this.#journal.reservations.find((item) => item.generation === generation);
      if (row?.state !== "reserved" || row.pid !== null) {
        throw new Error("FLEET_RESERVATION_NOT_UNCLAIMED");
      }
      const observed = await this.#ownership.client.query<{ present: boolean }>(
        "SELECT EXISTS(SELECT FROM pg_stat_activity WHERE application_name=ANY($1::text[])) AS present",
        [[row.applicationName, row.applicationName + ".settlement"]],
      );
      if (observed.rows[0]?.present !== false) {
        return false;
      }
      await this.persist({
        ...this.#journal,
        revision: this.#journal.revision + 1,
        reservations: this.#journal.reservations.filter((item) => item.generation !== generation),
      });
      return true;
    });
  }
  close(): Promise<void> {
    this.#closing = true;
    this.#closePromise ??= (async () => {
      await this.#tail;
      this.#closed = true;
      await this.#ownership.close();
    })();
    return this.#closePromise;
  }
}
