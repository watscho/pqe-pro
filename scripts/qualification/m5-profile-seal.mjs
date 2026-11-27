import { m5QualificationSet, m5DockerTarget } from "./docker-host.mjs";
import { lstat, readFile, writeFile, realpath } from "node:fs/promises";
import { createHash, X509Certificate } from "node:crypto";
import { join, resolve, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const project = "/Users/Vacho_Aivazov/Documents/pqe";
const root = `${project}/.runtime/${m5QualificationSet}/profiles`;
const pg17 = "postgres@sha256:b8faeff7712663c2773a190181e1246e37e364b887611c04658c28b44e2408fe";
const pg18 = "postgres@sha256:edb0c08dc33befd0262ab3b5cf1c4f3f8cfd8b09e88c05b45adee29d6761ddb6";
const targets = Object.freeze({
  pg17: {
    serverId: "63c1277c-1f94-4ef6-a733-6563105a1111",
    port: 59832,
    version: 170011,
    image: pg17,
  },
  pg18: {
    serverId: "4618d598-1f66-43b4-bca6-cc7c7717ef65",
    port: 60832,
    version: 180006,
    image: pg18,
  },
  control: {
    serverId: "deff2b5e-9bb0-4e8b-8aae-d906b530b9c2",
    port: 61832,
    version: 170011,
    image: pg17,
  },
});
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const schema = z.strictObject({
  version: z.literal(1),
  qualificationSet: z.literal(m5QualificationSet),
  runtimeId: z.literal(m5DockerTarget.runtimeId),
  endpoint: z.literal(m5DockerTarget.endpoint),
  profile: z.enum(["pg17", "pg18", "control"]),
  serverId: z.uuid(),
  containerId: digest,
  imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  imageReference: z.string().max(128),
  port: z.number().int(),
  postgresVersion: z.number().int(),
  systemIdentifier: z.string().regex(/^[1-9][0-9]{0,19}$/u),
  serverCertificateSha256: digest,
  caCertificateSha256: digest,
  volumes: z
    .array(
      z.strictObject({
        Name: z.string().min(1).max(128),
        Driver: z.literal("local"),
        Mountpoint: z.string().min(1).max(256),
        CreatedAt: z.string().min(1).max(64),
        Labels: z.record(z.string(), z.string()),
      }),
    )
    .length(2),
});

function targetFor(name) {
  if (
    process.env.PQE_PRO_QUALIFICATION_SET !== m5QualificationSet ||
    !Object.hasOwn(targets, name)
  ) {
    throw new Error("M5_PROFILE_EXPLICIT_TARGET_REQUIRED");
  }

  return targets[name];
}

export async function guardM5ProfilePath(name, path) {
  targetFor(name);
  const directory = join(root, name);
  const suffix = relative(directory, resolve(path));
  if (suffix === ".." || suffix.startsWith(`..${sep}`) || (await realpath(project)) !== project) {
    throw new Error("M5_PROFILE_PATH_OUTSIDE_TARGET");
  }
  let current = project;
  const parts = relative(project, resolve(path)).split(sep);
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error.code === "ENOENT") {
        return;
      }
      throw error;
    }
    if (
      info.isSymbolicLink() ||
      info.uid !== process.getuid() ||
      (!info.isDirectory() && (!info.isFile() || info.nlink !== 1)) ||
      (index < parts.length - 1 && !info.isDirectory())
    ) {
      throw new Error("M5_PROFILE_UNTRUSTED_PATH");
    }
  }
}

export function parseM5ProfileSeal(name, raw) {
  const target = targetFor(name);
  const seal = schema.parse(raw);
  if (
    seal.profile !== name ||
    seal.serverId !== target.serverId ||
    seal.port !== target.port ||
    seal.postgresVersion !== target.version ||
    seal.imageReference !== target.image
  ) {
    throw new Error("M5_PROFILE_SEAL_TARGET_MISMATCH");
  }
  const prefix = `pqe-pro-${name}-${target.serverId}`;
  for (const [index, suffix] of ["data", "tls"].entries()) {
    const volume = seal.volumes[index];
    if (
      volume.Name !== `${prefix}-${suffix}` ||
      volume.Mountpoint !== `/var/lib/docker/volumes/${prefix}-${suffix}/_data` ||
      !isDeepStrictEqual(volume.Labels, {
        "org.pqe.project": "progressive-query-engine",
        "org.pqe.profile": name,
        "org.pqe.identity": target.serverId,
        "org.pqe.qualification_set": m5QualificationSet,
      })
    ) {
      throw new Error("M5_PROFILE_SEAL_VOLUME_MISMATCH");
    }
  }

  return Object.freeze(seal);
}

export async function readM5ProfileSeal(name) {
  const path = join(root, name, "physical-seal.json");
  await guardM5ProfilePath(name, path);
  const info = await lstat(path);
  if (!info.isFile() || info.size > 16384 || (info.mode & 0o777) !== 0o600) {
    throw new Error("M5_PROFILE_SEAL_FILE_BOUNDARY");
  }

  return parseM5ProfileSeal(name, JSON.parse(await readFile(path, "utf8")));
}

async function observe(name, manifest, client, command) {
  const target = targetFor(name);
  const directory = join(root, name);
  if (
    manifest.id !== target.serverId ||
    manifest.directory !== directory ||
    manifest.qualificationSet !== m5QualificationSet
  ) {
    throw new Error("M5_PROFILE_SEAL_MANIFEST_MISMATCH");
  }
  const container = JSON.parse(command("docker", ["inspect", manifest.containerId]))[0];
  const row = (
    await client.query(
      "SELECT system_identifier::text AS id,current_setting('server_version_num')::integer AS version FROM pg_control_system()",
    )
  ).rows[0];
  const certificates = {};
  for (const name of ["server", "ca"]) {
    const path = join(directory, `${name}.crt`);
    await guardM5ProfilePath(manifest.name, path);
    certificates[name] = createHash("sha256")
      .update(new X509Certificate(await readFile(path)).raw)
      .digest("hex");
  }
  const prefix = `pqe-pro-${name}-${target.serverId}`;
  const volumes = JSON.parse(
    command("docker", ["volume", "inspect", `${prefix}-data`, `${prefix}-tls`]),
  ).map(({ Name, Driver, Mountpoint, CreatedAt, Labels }) => ({
    Name,
    Driver,
    Mountpoint,
    CreatedAt,
    Labels,
  }));

  return parseM5ProfileSeal(name, {
    version: 1,
    qualificationSet: m5QualificationSet,
    runtimeId: command("docker", ["info", "--format", "{{.ID}}"]),
    endpoint: m5DockerTarget.endpoint,
    profile: name,
    serverId: manifest.id,
    containerId: container.Id,
    imageId: container.Image,
    imageReference: container.Config.Image,
    port: manifest.port,
    postgresVersion: row.version,
    systemIdentifier: row.id,
    serverCertificateSha256: certificates.server,
    caCertificateSha256: certificates.ca,
    volumes,
  });
}

export async function publishM5ProfileSeal(name, manifest, client, command) {
  const value = await observe(name, manifest, client, command);
  const path = join(root, name, "physical-seal.json");
  await guardM5ProfilePath(name, path);
  await writeFile(path, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}

export async function verifyM5ProfileSeal(name, manifest, client, command) {
  const expected = await readM5ProfileSeal(name);
  const actual = await observe(name, manifest, client, command);
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error("M5_PROFILE_PHYSICAL_IDENTITY_CHANGED");
  }
}
