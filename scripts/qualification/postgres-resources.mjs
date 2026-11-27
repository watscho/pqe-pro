import { z } from "zod";
import {
  postgresDurabilityColumns,
  postgresDurabilitySchema,
} from "../../src/shared/infrastructure/postgres-durability.ts";

const resourceShape = {
  NanoCpus: z.number().int().positive(),
  Memory: z.literal(536870912),
  MemorySwap: z.literal(1073741824),
  CpuPeriod: z.literal(0),
  CpuQuota: z.literal(0),
  CpuShares: z.literal(0),
  CpusetCpus: z.literal(""),
  PidsLimit: z.null(),
  ShmSize: z.literal(67108864),
};
const frozenSchema = z.strictObject(resourceShape);
const dockerSchema = z.object(resourceShape);
const sourceResources = Object.freeze({
  NanoCpus: 1000000000,
  Memory: 536870912,
  MemorySwap: 1073741824,
  CpuPeriod: 0,
  CpuQuota: 0,
  CpuShares: 0,
  CpusetCpus: "",
  PidsLimit: null,
  ShmSize: 67108864,
});
const controlResources = Object.freeze({ ...sourceResources, NanoCpus: 2000000000 });
const settingsShape = {
  ...postgresDurabilitySchema.shape,
  walSyncMethod: z.enum(["fdatasync", "open_datasync"]),
  walInitZero: z.enum(["on", "off"]),
  walRecycle: z.enum(["on", "off"]),
  sharedBuffers: z.literal("32MB"),
  walBuffers: z.literal("1MB"),
  trackIoTiming: z.enum(["off", "on"]),
  trackWalIoTiming: z.enum(["off", "on"]),
  commitDelayUs: z.literal(0),
  commitSiblings: z.literal(5),
};
export const postgresProfileSettingsColumns =
  `${postgresDurabilityColumns},current_setting('wal_sync_method') AS "walSyncMethod",` +
  "current_setting('wal_init_zero') AS \"walInitZero\",current_setting('wal_recycle') AS \"walRecycle\"," +
  "current_setting('shared_buffers') AS \"sharedBuffers\",current_setting('wal_buffers') AS \"walBuffers\"," +
  "current_setting('track_io_timing') AS \"trackIoTiming\",current_setting('track_wal_io_timing') AS \"trackWalIoTiming\"," +
  "current_setting('commit_delay')::integer AS \"commitDelayUs\",current_setting('commit_siblings')::integer AS \"commitSiblings\"";
const settingsSchema = z.strictObject(settingsShape);
const settingsProjectionSchema = z.object(settingsShape);
const sourceSettings = Object.freeze({
  fsync: "on",
  fullPageWrites: "on",
  synchronousCommit: "on",
  walSyncMethod: "fdatasync",
  walInitZero: "on",
  walRecycle: "on",
  sharedBuffers: "32MB",
  walBuffers: "1MB",
  trackIoTiming: "off",
  trackWalIoTiming: "off",
  commitDelayUs: 0,
  commitSiblings: 5,
});
const controlSettings = Object.freeze({
  ...sourceSettings,
  walSyncMethod: "open_datasync",
  trackIoTiming: "on",
  trackWalIoTiming: "on",
});
const bufferedControlSettings = Object.freeze({ ...controlSettings, walSyncMethod: "fdatasync" });
const sparseControlSettings = Object.freeze({
  ...bufferedControlSettings,
  walInitZero: "off",
  walRecycle: "off",
});

export function referencePostgresSettings(
  activeControl,
  controlWalSyncMethod = "open_datasync",
  controlWalLayout = "recycled",
) {
  if (
    typeof activeControl !== "boolean" ||
    !["open_datasync", "fdatasync"].includes(controlWalSyncMethod) ||
    (!activeControl && controlWalSyncMethod !== "open_datasync") ||
    !["recycled", "sparse"].includes(controlWalLayout) ||
    (controlWalLayout === "sparse" && (!activeControl || controlWalSyncMethod !== "fdatasync"))
  ) {
    throw new Error("PRO_PROFILE_DURABILITY_GUARD");
  }

  if (!activeControl) {
    return sourceSettings;
  }

  if (controlWalLayout === "sparse") {
    return sparseControlSettings;
  }

  return controlWalSyncMethod === "fdatasync" ? bufferedControlSettings : controlSettings;
}

export function parsePostgresSettings(
  raw,
  activeControl,
  controlWalSyncMethod = "open_datasync",
  controlWalLayout = "recycled",
) {
  const result = settingsSchema.safeParse(raw);
  const expected = referencePostgresSettings(activeControl, controlWalSyncMethod, controlWalLayout);

  if (
    !result.success ||
    Object.entries(expected).some(([key, value]) => result.data[key] !== value)
  ) {
    throw new Error("PRO_PROFILE_DURABILITY_GUARD");
  }

  return Object.freeze(result.data);
}

/** Server identity facts accompany the qualified durability, buffer and timing values. */
export function readDatabasePostgresSettings(
  raw,
  activeControl,
  controlWalSyncMethod = "open_datasync",
  controlWalLayout = "recycled",
) {
  const result = settingsProjectionSchema.safeParse(raw);
  if (!result.success) {
    throw new Error("PRO_PROFILE_DURABILITY_GUARD");
  }

  return parsePostgresSettings(result.data, activeControl, controlWalSyncMethod, controlWalLayout);
}

/** Only the active rc4 control server uses the two-CPU reference profile. */
export function referencePostgresResources(activeControl) {
  if (typeof activeControl !== "boolean") {
    throw new Error("PRO_PROFILE_RESOURCE_GUARD");
  }

  return activeControl ? controlResources : sourceResources;
}

/** Frozen evidence contains exactly the pinned public resource fields. */
export function parsePostgresResources(raw, activeControl) {
  const result = frozenSchema.safeParse(raw);
  const expected = referencePostgresResources(activeControl);

  if (
    !result.success ||
    Object.entries(expected).some(([key, value]) => result.data[key] !== value)
  ) {
    throw new Error("PRO_PROFILE_RESOURCE_GUARD");
  }

  return Object.freeze(result.data);
}

/** Docker HostConfig has other fields; only the resource projection crosses this boundary. */
export function readDockerPostgresResources(raw, activeControl) {
  const result = dockerSchema.safeParse(raw);
  if (!result.success) {
    throw new Error("PRO_PROFILE_RESOURCE_GUARD");
  }

  return parsePostgresResources(result.data, activeControl);
}
