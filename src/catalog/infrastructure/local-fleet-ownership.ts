import { Client } from "pg";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import {
  fleetOwnerSchema,
  writerIntentSchema,
  type FleetOwner,
  type WriterIntent,
} from "../../execution/domain/fleet.ts";
import type { PostgresConfig } from "./postgres-config.ts";

export type FleetCheckpoint =
  "writer_registered" | "owner_published" | "journal_synced" | "journal_renamed";
export interface FleetOpenOptions {
  readonly recoverStaleOwner?: boolean;
  /** Trusted infrastructure test barrier; never configured from HTTP or environment. */
  readonly checkpoint?: (point: FleetCheckpoint) => Promise<void>;
}
const legacyOwnerSchema = z.strictObject({
  pid: z.number().int().positive(),
  token: z.uuid(),
  fleetId: z.uuid(),
});
type PreviousOwner = FleetOwner | z.infer<typeof legacyOwnerSchema>;
const code = (error: unknown): unknown => Reflect.get(Object(error), "code");
export function processAbsent(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (code(error) === "ESRCH") {
      return true;
    }
    throw new Error("FLEET_PROCESS_IDENTITY_UNCERTAIN", { cause: error });
  }
}
export async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}
export async function privateJson(path: string, maximum = 32768): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const metadata = await file.stat();
    if (!metadata.isFile() || metadata.size > maximum) {
      throw new Error("FLEET_METADATA_FILE_REJECTED");
    }
    const bytes = await file.readFile();
    if (bytes.byteLength > maximum) {
      throw new Error("FLEET_METADATA_FILE_REJECTED");
    }
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return value;
  } finally {
    await file.close();
  }
}

/** PostgreSQL serializes contenders; immutable process intents fence lost-session file I/O. */
export class LocalFleetOwnership {
  readonly token = randomUUID();
  readonly client: Client;
  readonly ownerPath: string;
  readonly writersPath: string;
  #intent: WriterIntent;
  #intentPublished = false;
  #ownerPublished = false;
  #healthy = true;
  #closed = false;
  #previous: PreviousOwner | null = null;
  #legacy = false;
  #deadWriters: WriterIntent[] = [];
  #options: FleetOpenOptions;

  private constructor(
    config: PostgresConfig,
    file: string,
    fleetId: string,
    options: FleetOpenOptions,
  ) {
    this.ownerPath = file + ".owner";
    this.writersPath = file + ".writers";
    this.#options = options;
    this.#intent = writerIntentSchema.parse({
      version: 1,
      pid: process.pid,
      token: this.token,
      fleetId,
      clusterId: config.clusterId,
      createdAt: new Date().toISOString(),
    });
    this.client = new Client({
      ...config,
      application_name: `pqe.fleet.control.${fleetId.slice(0, 8)}`,
      ssl: false,
      connectionTimeoutMillis: 250,
      statement_timeout: 500,
      query_timeout: 750,
    });
    this.client.on("error", () => {
      this.#healthy = false;
    });
  }

  static async acquire(
    config: PostgresConfig,
    file: string,
    fleetId: string,
    options: FleetOpenOptions,
  ): Promise<LocalFleetOwnership> {
    const ownership = new LocalFleetOwnership(config, file, fleetId, options);
    try {
      await ownership.client.connect();
      const guard = await ownership.client.query<{
        marker: string;
        version: number;
        role: string;
        readonly: string;
        locked: boolean;
      }>(
        "SELECT (SELECT cluster_id::text FROM pqe.ownership WHERE singleton) AS marker,current_setting('server_version_num')::integer AS version,current_user AS role,current_setting('transaction_read_only') AS readonly,pg_try_advisory_lock(782103,300) AS locked",
      );
      const row = guard.rows[0];
      if (
        row?.marker !== config.clusterId ||
        row.version < 170000 ||
        row.version >= 180000 ||
        row.role !== "pqe_reader" ||
        row.readonly !== "on"
      ) {
        throw new Error("FLEET_COORDINATOR_GUARD_FAILED");
      }
      if (!row.locked) {
        throw new Error("FLEET_COORDINATOR_LOCK_BUSY");
      }
      await ownership.registerWriter();
      await options.checkpoint?.("writer_registered");
      await ownership.assertSession();
      await ownership.inspectWriters();
      await ownership.inspectOwner();
      if (ownership.hadPreviousOwner && !options.recoverStaleOwner) {
        throw new Error("FLEET_STALE_OWNER_RECOVERY_REQUIRED");
      }
      return ownership;
    } catch (error) {
      await ownership.close().catch(() => {
        /* Preserve ambiguous ownership instead of deleting a foreign record. */
      });
      throw error;
    }
  }

  get hadPreviousOwner(): boolean {
    return this.#previous !== null || this.#deadWriters.length > 0;
  }
  diagnostics() {
    return {
      owner: this.owner(),
      recoveredFrom: this.#previous,
      staleWriterTokens: this.#deadWriters.map((value) => value.token),
    };
  }
  private owner(): FleetOwner {
    return fleetOwnerSchema.parse({
      version: 2,
      pid: process.pid,
      token: this.token,
      fleetId: this.#intent.fleetId,
      clusterId: this.#intent.clusterId,
    });
  }
  private async registerWriter(): Promise<void> {
    await mkdir(this.writersPath, { recursive: true, mode: 0o700 });
    const temporary = `${this.writersPath}/.next-${this.token}`;
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(this.#intent) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    // A published intent is complete and immutable; a partial temp file grants no authority.
    await link(temporary, `${this.writersPath}/${this.token}.json`);
    this.#intentPublished = true;
    await syncDirectory(this.writersPath);
    await unlink(temporary);
  }
  private async inspectWriters(): Promise<void> {
    const entries = await readdir(this.writersPath);
    if (entries.length > 128) {
      throw new Error("FLEET_WRITER_METADATA_LIMIT");
    }
    for (const name of entries) {
      if (/^\.next-[a-f0-9-]{36}$/u.test(name)) {
        continue;
      }
      if (!/^[a-f0-9-]{36}\.json$/u.test(name)) {
        throw new Error("FLEET_WRITER_METADATA_REJECTED");
      }
      let value: unknown;
      try {
        value = await privateJson(`${this.writersPath}/${name}`, 4096);
      } catch (error) {
        if (code(error) === "ENOENT") {
          continue;
        }
        throw error;
      }
      const writer = writerIntentSchema.parse(value);
      if (
        name !== `${writer.token}.json` ||
        writer.fleetId !== this.#intent.fleetId ||
        writer.clusterId !== this.#intent.clusterId
      ) {
        throw new Error("FLEET_WRITER_IDENTITY_MISMATCH");
      }
      if (writer.token === this.token) {
        continue;
      }
      if (!processAbsent(writer.pid)) {
        throw new Error("FLEET_WRITER_STILL_ALIVE");
      }
      this.#deadWriters.push(writer);
    }
  }
  private async inspectOwner(): Promise<void> {
    let metadata;
    try {
      metadata = await lstat(this.ownerPath);
    } catch (error) {
      if (code(error) === "ENOENT") {
        return;
      }
      throw error;
    }
    if (metadata.isDirectory()) {
      const entries = await readdir(this.ownerPath);
      if (entries.length !== 1 || entries[0] !== "owner.json") {
        throw new Error("FLEET_LEGACY_OWNER_AMBIGUOUS");
      }
      this.#previous = legacyOwnerSchema.parse(
        await privateJson(this.ownerPath + "/owner.json", 4096),
      );
      this.#legacy = true;
    } else {
      const owner = fleetOwnerSchema.parse(await privateJson(this.ownerPath, 4096));
      this.#previous = owner;
      if (owner.clusterId !== this.#intent.clusterId) {
        throw new Error("FLEET_OWNER_IDENTITY_MISMATCH");
      }
    }
    if (this.#previous.fleetId !== this.#intent.fleetId) {
      throw new Error("FLEET_OWNER_IDENTITY_MISMATCH");
    }
    if (!processAbsent(this.#previous.pid)) {
      throw new Error("FLEET_OWNER_STILL_ALIVE");
    }
  }
  private async assertSession(): Promise<void> {
    if (!this.#healthy || this.#closed) {
      throw new Error("FLEET_COORDINATOR_UNAVAILABLE");
    }
    try {
      const result = await this.client.query<{ held: boolean }>(
        "SELECT EXISTS(SELECT FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid() AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND classid=782103::oid AND objid=300::oid AND objsubid=2 AND mode='ExclusiveLock' AND granted) AS held",
      );
      if (result.rows[0]?.held !== true) {
        throw new Error("FLEET_COORDINATOR_FENCE_LOST");
      }
    } catch (error) {
      this.#healthy = false;
      throw new Error("FLEET_COORDINATOR_UNAVAILABLE", { cause: error });
    }
  }
  async assertCurrent(): Promise<void> {
    try {
      await this.assertSession();
      const intent = writerIntentSchema.parse(
        await privateJson(`${this.writersPath}/${this.token}.json`, 4096),
      );
      if (
        intent.token !== this.token ||
        intent.pid !== process.pid ||
        intent.clusterId !== this.#intent.clusterId ||
        intent.fleetId !== this.#intent.fleetId
      ) {
        throw new Error("FLEET_WRITER_OWNERSHIP_CHANGED");
      }
      if (this.#ownerPublished) {
        const owner = fleetOwnerSchema.parse(await privateJson(this.ownerPath, 4096));
        if (
          owner.token !== this.token ||
          owner.pid !== process.pid ||
          owner.clusterId !== intent.clusterId ||
          owner.fleetId !== intent.fleetId
        ) {
          throw new Error("FLEET_WRITER_OWNERSHIP_CHANGED");
        }
      }
    } catch (error) {
      this.#healthy = false;
      throw error;
    }
  }
  async publishOwner(): Promise<void> {
    await this.assertCurrent();
    if (this.#legacy && this.#previous) {
      // Preserve the complete legacy record; no journal or reservation is reset.
      await rename(this.ownerPath, this.ownerPath + ".legacy-" + this.#previous.token);
    }
    const temporary = this.ownerPath + ".next-" + this.token;
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(this.owner()) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    await this.assertCurrent();
    await rename(temporary, this.ownerPath);
    this.#ownerPublished = true;
    await syncDirectory(dirname(this.ownerPath));
    await this.#options.checkpoint?.("owner_published");
    await this.assertCurrent();
    for (const writer of this.#deadWriters) {
      if (!processAbsent(writer.pid)) {
        throw new Error("FLEET_PROCESS_IDENTITY_UNCERTAIN");
      }
      await unlink(`${this.writersPath}/${writer.token}.json`);
    }
    await syncDirectory(this.writersPath);
  }
  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    await this.client.end();
    if (this.#ownerPublished) {
      const owner = fleetOwnerSchema.parse(await privateJson(this.ownerPath, 4096));
      if (owner.token !== this.token || owner.pid !== process.pid) {
        throw new Error("FLEET_WRITER_OWNERSHIP_CHANGED");
      }
      await unlink(this.ownerPath);
      await syncDirectory(dirname(this.ownerPath));
    }
    if (this.#intentPublished) {
      await unlink(`${this.writersPath}/${this.token}.json`);
      await syncDirectory(this.writersPath);
    }
  }
}
