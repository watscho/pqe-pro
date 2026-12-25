import {
  qualificationDockerArguments,
  inspectReferenceDockerHost,
  m5QualificationSet,
} from "../../scripts/qualification/docker-host.mjs";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import {
  guardM5ProfilePath,
  readM5ProfileSeal,
  publishM5ProfileSeal,
  verifyM5ProfileSeal,
} from "../../scripts/qualification/m5-profile-seal.mjs";
import { mkdir, readFile, writeFile, access, statfs } from "node:fs/promises";
import { resolve, join } from "node:path";
import { randomBytes, randomUUID, X509Certificate } from "node:crypto";
import { Client } from "pg";
import { z } from "zod";
import {
  referencePostgresResources,
  readDockerPostgresResources,
  referencePostgresSettings,
  postgresProfileSettingsColumns,
  readDatabasePostgresSettings,
} from "../../scripts/qualification/postgres-resources.mjs";

// Pure imports may use the default; every profile I/O entry requires the explicit variable.
export const qualificationSet = process.env.PQE_PRO_QUALIFICATION_SET ?? "component";
/** AGENTS.md: a database target is chosen only by the allowlist and an explicit owned set. */
export function requireExplicitQualificationSet() {
  if (process.env.PQE_PRO_QUALIFICATION_SET === undefined) {
    throw new Error("EXPLICIT_OWNED_QUALIFICATION_REQUIRED");
  }
}
const qualificationSets = Object.freeze({
  component: { directory: ".runtime/profiles", portOffset: 0 },
  "candidate-20261026": {
    directory: ".runtime/candidate-20261026/profiles",
    portOffset: 100,
  },
  "candidate-20261027": {
    directory: ".runtime/candidate-20261027/profiles",
    portOffset: 200,
  },
  "candidate-20261027-rc1": {
    directory: ".runtime/candidate-20261027-rc1/profiles",
    portOffset: 300,
  },
  "candidate-20261027-rc2": {
    directory: ".runtime/candidate-20261027-rc2/profiles",
    portOffset: 400,
  },
  "candidate-20261027-rc3": {
    directory: ".runtime/candidate-20261027-rc3/profiles",
    portOffset: 500,
    ids: Object.freeze({
      pg17: "bdece5a2-e2e0-4afa-91c3-8d5b130d36ab",
      pg18: "f804dae2-d91d-4d12-850f-deeb2ec504c3",
      control: "b9402f14-504e-4013-89da-39b9e2be1c8f",
    }),
  },
  "candidate-20261028-rc4": {
    directory: ".runtime/candidate-20261028-rc4/profiles",
    portOffset: 600,
    ids: Object.freeze({
      pg17: "9899539e-60c9-4c42-974b-500716433234",
      pg18: "fe6c505c-da7e-4151-853b-1424a2b6f42c",
      control: "caff24ca-5c4c-4302-9937-64ce1a1111a6",
    }),
  },
  "candidate-20261029-rc5": {
    directory: ".runtime/candidate-20261029-rc5/profiles",
    portOffset: 700,
    ids: Object.freeze({
      pg17: "87d0d278-bd7f-4ee7-9a40-f6995daba970",
      pg18: "a968cbdc-0cc1-4fb8-a21e-77cc6a5b4c25",
      control: "d4996d6b-b08f-4d8f-ab6c-fef9330c7e70",
    }),
  },
  "candidate-20261029-rc6": {
    directory: ".runtime/candidate-20261029-rc6/profiles",
    portOffset: 800,
    ids: Object.freeze({
      pg17: "70a8e44a-9458-46c5-8182-f179a3bac654",
      pg18: "2e8a0f2f-4f7d-4673-996b-5bf59aaa304e",
      control: "338fb0e9-847c-4c9e-8bca-97d55cd102f6",
    }),
  },
  "candidate-20261029-rc7": {
    directory: ".runtime/candidate-20261029-rc7/profiles",
    portOffset: 900,
    ids: Object.freeze({
      pg17: "b057b18b-12c4-4628-b5a5-f52eea8019ac",
      pg18: "f7874d79-8f65-41a8-ba36-ddc0347fb9a8",
      control: "24dc324b-e641-4987-94a5-f220604f3967",
    }),
  },
  "candidate-20261031-rc8": {
    directory: ".runtime/candidate-20261031-rc8/profiles",
    portOffset: 3000,
    ids: Object.freeze({
      pg17: "166e05b9-2e0f-4022-ac3f-beabe93b5b19",
      pg18: "ee28a698-e654-4d23-8905-1f8e8046926c",
      control: "9f66be2f-dc43-400b-9f05-e8fa4fea0a3a",
    }),
  },
  "candidate-20261101-rc9": {
    directory: ".runtime/candidate-20261101-rc9/profiles",
    portOffset: 3100,
    ids: Object.freeze({
      pg17: "774b42c6-95cc-428a-a179-9a83f7a437d5",
      pg18: "961b2ae9-f843-46fa-bb8b-a965341797ee",
      control: "142af6a2-6108-4140-b9ae-cc601a10bc5c",
    }),
  },
  "candidate-20261104-rc10": {
    directory: ".runtime/candidate-20261104-rc10/profiles",
    portOffset: 3200,
    ids: Object.freeze({
      pg17: "727b7c10-9c06-44fe-9dab-e4f1ff675571",
      pg18: "a552d7b2-6110-4171-8594-354165e012f5",
      control: "2a966180-ae38-430f-9fe5-30bb89bafabc",
    }),
  },
  "candidate-20261104-rc11": {
    directory: ".runtime/candidate-20261104-rc11/profiles",
    portOffset: 3300,
    ids: Object.freeze({
      pg17: "726983b8-774f-4451-a013-a16f6feff014",
      pg18: "6d0e5e4c-e2e3-4c62-98aa-d7b63aa1834e",
      control: "113b240a-970f-4fdb-b25f-7930f09d2111",
    }),
  },
  "candidate-20261112-m5-rc12": {
    directory: ".runtime/candidate-20261112-m5-rc12/profiles",
    portOffset: 3400,
    ids: Object.freeze({
      pg17: "63c1277c-1f94-4ef6-a733-6563105a1111",
      pg18: "4618d598-1f66-43b4-bca6-cc7c7717ef65",
      control: "deff2b5e-9bb0-4e8b-8aae-d906b530b9c2",
    }),
  },
});
if (!Object.hasOwn(qualificationSets, qualificationSet)) {
  throw new Error("UNKNOWN_OWNED_PRO_QUALIFICATION_SET");
}
if (
  ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"].some(
    (name) => process.env[name],
  )
) {
  throw new Error("PRO_PROFILE_AMBIENT_DOCKER_OVERRIDE");
}
const selectedSet = qualificationSets[qualificationSet];
const qualifiedControlSet =
  qualificationSet === "candidate-20261028-rc4" ||
  qualificationSet === "candidate-20261029-rc5" ||
  qualificationSet === "candidate-20261029-rc6" ||
  qualificationSet === "candidate-20261029-rc7" ||
  qualificationSet === "candidate-20261031-rc8" ||
  qualificationSet === "candidate-20261101-rc9" ||
  qualificationSet === "candidate-20261104-rc10" ||
  qualificationSet === "candidate-20261104-rc11" ||
  qualificationSet === m5QualificationSet;
const directory = resolve(selectedSet.directory);
const portOffset = selectedSet.portOffset;
const project = "progressive-query-engine";
const profiles = Object.freeze({
  pg17: {
    port: 56432 + portOffset,
    major: 17,
    database: "pqe_pro_source",
    image: "postgres@sha256:b8faeff7712663c2773a190181e1246e37e364b887611c04658c28b44e2408fe",
  },
  pg18: {
    port: 57432 + portOffset,
    major: 18,
    database: "pqe_pro_source",
    image: "postgres@sha256:edb0c08dc33befd0262ab3b5cf1c4f3f8cfd8b09e88c05b45adee29d6761ddb6",
  },
  control: {
    port: 58432 + portOffset,
    major: 17,
    database: "pqe_pro_control",
    image: "postgres@sha256:b8faeff7712663c2773a190181e1246e37e364b887611c04658c28b44e2408fe",
  },
});
export function profileTarget(name) {
  if (!Object.hasOwn(profiles, name)) {
    throw new Error("UNKNOWN_PRO_PROFILE");
  }
  const selected = profiles[name];
  const usePg17DataMount =
    (qualificationSet === "candidate-20261027-rc3" || qualifiedControlSet) && selected.major === 17;
  const dataMountPath = usePg17DataMount ? "/var/lib/postgresql/data" : "/var/lib/postgresql";
  return Object.freeze({
    name,
    qualificationSet,
    directory: join(directory, name),
    port: selected.port,
    database: selected.database,
    image: selected.image,
    dataMountPath,
    dataDirectory: `${dataMountPath}/pqe-data`,
    ...(selectedSet.ids ? { id: selectedSet.ids[name] } : {}),
  });
}

export function profileResources(name) {
  profileTarget(name);

  return referencePostgresResources(qualifiedControlSet && name === "control");
}

export function parseProfileResources(name, raw) {
  profileTarget(name);

  return readDockerPostgresResources(raw, qualifiedControlSet && name === "control");
}

export function profileSettings(name) {
  profileTarget(name);

  const activeControl = qualifiedControlSet && name === "control";
  const controlWalSyncMethod =
    activeControl &&
    (qualificationSet === "candidate-20261029-rc7" ||
      qualificationSet === "candidate-20261031-rc8" ||
      qualificationSet === "candidate-20261101-rc9" ||
      qualificationSet === "candidate-20261104-rc10" ||
      qualificationSet === "candidate-20261104-rc11" ||
      qualificationSet === m5QualificationSet)
      ? "fdatasync"
      : "open_datasync";

  const controlWalLayout =
    activeControl &&
    (qualificationSet === "candidate-20261101-rc9" ||
      qualificationSet === "candidate-20261104-rc10")
      ? "sparse"
      : "recycled";

  return referencePostgresSettings(activeControl, controlWalSyncMethod, controlWalLayout);
}

export function parseProfileSettings(name, raw) {
  profileTarget(name);

  const activeControl = qualifiedControlSet && name === "control";
  const controlWalSyncMethod =
    activeControl &&
    (qualificationSet === "candidate-20261029-rc7" ||
      qualificationSet === "candidate-20261031-rc8" ||
      qualificationSet === "candidate-20261101-rc9" ||
      qualificationSet === "candidate-20261104-rc10" ||
      qualificationSet === "candidate-20261104-rc11" ||
      qualificationSet === m5QualificationSet)
      ? "fdatasync"
      : "open_datasync";

  const controlWalLayout =
    activeControl &&
    (qualificationSet === "candidate-20261101-rc9" ||
      qualificationSet === "candidate-20261104-rc10")
      ? "sparse"
      : "recycled";

  return readDatabasePostgresSettings(raw, activeControl, controlWalSyncMethod, controlWalLayout);
}
const manifestSchema = z.strictObject({
  version: z.literal(1),
  project: z.literal(project),
  name: z.enum(["pg17", "pg18", "control"]),
  id: z.uuid(),
  containerId: z.string().regex(/^[0-9a-f]{64}$/u),
  image: z.string(),
  port: z.number().int(),
  database: z.string(),
  ownerPassword: z.string().regex(/^[0-9a-f]{48}$/u),
  readerPassword: z.string().regex(/^[0-9a-f]{48}$/u),
  directory: z.string(),
  qualificationSet: z
    .enum([
      "component",
      "candidate-20261026",
      "candidate-20261027",
      "candidate-20261027-rc1",
      "candidate-20261027-rc2",
      "candidate-20261027-rc3",
      "candidate-20261028-rc4",
      "candidate-20261029-rc5",
      "candidate-20261029-rc6",
      "candidate-20261029-rc7",
      "candidate-20261031-rc8",
      "candidate-20261101-rc9",
      "candidate-20261104-rc10",
      "candidate-20261104-rc11",
      "candidate-20261112-m5-rc12",
    ])
    .default("component"),
});
function command(name, args, input) {
  const value = spawnSync(name, name === "docker" ? qualificationDockerArguments(args) : args, {
    encoding: "utf8",
    ...(input === undefined ? {} : { input }),
    maxBuffer: 2 * 1024 * 1024,
  });
  if (value.status !== 0) {
    throw commandFailure(name, args, value);
  }
  return value.stdout.trim();
}
/** Docker gives the reason only on stderr, for example a port that another program holds. */
export function commandFailure(name, args, { status, stderr }) {
  const reason = name === "docker" ? (stderr ?? "").replace(/\s+/gu, " ").trim().slice(0, 500) : "";
  const failure = `${name} ${args[0] ?? ""} failed (${status ?? "unavailable"})`;
  return new Error(reason ? `${failure}: ${reason}` : failure);
}

/** Do not inherit the host OpenSSL configuration's certificate extension defaults. */
export function certificateAuthorityArguments(directory) {
  return [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "30",
    "-subj",
    "/CN=PQE isolated qualification CA",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-keyout",
    join(directory, "ca.key"),
    "-out",
    join(directory, "ca.crt"),
  ];
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
function labels(name, id) {
  return [
    "--label",
    `org.pqe.project=${project}`,
    "--label",
    `org.pqe.profile=${name}`,
    "--label",
    `org.pqe.identity=${id}`,
    "--label",
    `org.pqe.qualification_set=${qualificationSet}`,
  ];
}
function inspect(manifest) {
  const raw = JSON.parse(command("docker", ["inspect", manifest.containerId]));
  const container = z
    .array(
      z.object({
        Id: z.string(),
        Config: z.object({ Image: z.string(), Labels: z.record(z.string(), z.string()) }),
        State: z.object({ Running: z.boolean() }),
        HostConfig: z.looseObject({
          PortBindings: z.record(
            z.string(),
            z.array(z.object({ HostIp: z.string(), HostPort: z.string() })).nullable(),
          ),
        }),
      }),
    )
    .length(1)
    .parse(raw)[0];
  if (
    !container ||
    container.Id !== manifest.containerId ||
    container.Config.Image !== manifest.image ||
    container.Config.Labels["org.pqe.project"] !== project ||
    container.Config.Labels["org.pqe.profile"] !== manifest.name ||
    container.Config.Labels["org.pqe.identity"] !== manifest.id ||
    (container.Config.Labels["org.pqe.qualification_set"] ?? "component") !== qualificationSet ||
    JSON.stringify(container.HostConfig.PortBindings) !==
      JSON.stringify({ "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: String(manifest.port) }] })
  ) {
    throw new Error("PRO_PROFILE_OWNERSHIP_GUARD");
  }

  parseProfileResources(manifest.name, container.HostConfig);

  return container;
}
export function parseProfileManifest(name, raw) {
  const selected = profileTarget(name);
  const manifest = manifestSchema.parse(raw);
  if (
    manifest.name !== name ||
    manifest.directory !== selected.directory ||
    manifest.image !== selected.image ||
    manifest.port !== selected.port ||
    manifest.database !== selected.database ||
    manifest.qualificationSet !== qualificationSet ||
    (selected.id !== undefined && manifest.id !== selected.id)
  ) {
    throw new Error("PRO_PROFILE_MANIFEST_GUARD");
  }
  return manifest;
}
export async function readProfile(name) {
  requireExplicitQualificationSet();
  const selected = profileTarget(name);
  if (qualificationSet === m5QualificationSet) {
    await guardM5ProfilePath(name, join(selected.directory, "manifest.json"));
  }
  return parseProfileManifest(
    name,
    JSON.parse(await readFile(join(selected.directory, "manifest.json"), "utf8")),
  );
}
export async function connectionConfig(name, role = "pqe_pro_reader") {
  const manifest = await readProfile(name);
  return {
    host: "127.0.0.1",
    port: manifest.port,
    database: manifest.database,
    user: role,
    password: role === "pqe_pro_owner" ? manifest.ownerPassword : manifest.readerPassword,
    ssl: {
      ca: await readFile(join(manifest.directory, "ca.crt"), "utf8"),
      servername: "localhost",
      rejectUnauthorized: true,
    },
  };
}
export async function guardProfile(name) {
  if (qualificationSet === m5QualificationSet) {
    await inspectReferenceDockerHost();
    await readM5ProfileSeal(name);
  }
  const manifest = await readProfile(name);
  inspect(manifest);
  const client = new Client({
    ...(await connectionConfig(name, "pqe_pro_owner")),
    connectionTimeoutMillis: 2000,
    statement_timeout: 1000,
    query_timeout: 1500,
    application_name: "pqe.pro.profile-guard",
  });
  try {
    await client.connect();
    const row = (
      await client.query(
        `SELECT current_database() AS database, current_setting('server_version_num')::integer AS version, (SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS id,${postgresProfileSettingsColumns}`,
      )
    ).rows[0];
    if (
      row.database !== manifest.database ||
      row.id !== manifest.id ||
      Math.floor(row.version / 10000) !== profiles[name].major
    ) {
      throw new Error("PRO_DATABASE_IDENTITY_GUARD");
    }

    parseProfileSettings(name, row);
    if (qualificationSet === m5QualificationSet) {
      await verifyM5ProfileSeal(name, manifest, client, command);
    }
  } finally {
    await client.end();
  }
  return manifest;
}
async function create(name) {
  const selected = profiles[name];
  const target = profileTarget(name);
  const resources = profileResources(name);
  const settings = profileSettings(name);
  const path = target.directory;
  const manifestFile = join(path, "manifest.json");
  if (qualificationSet === m5QualificationSet) {
    await guardM5ProfilePath(name, manifestFile);
  }
  if (await exists(manifestFile)) {
    if (qualificationSet === m5QualificationSet) {
      await readM5ProfileSeal(name);
    }
    return { manifest: await readProfile(name), created: false };
  }
  if (await exists(path)) {
    throw new Error("REFUSING_PARTIAL_OR_UNOWNED_PRO_PROFILE");
  }

  if (
    qualificationSet === "candidate-20261101-rc9" ||
    qualificationSet === "candidate-20261104-rc10" ||
    qualificationSet === "candidate-20261104-rc11" ||
    qualificationSet === m5QualificationSet
  ) {
    const disk = await statfs(resolve("."), { bigint: true });
    if (disk.bavail * disk.bsize < 20n * 1024n ** 3n) {
      let candidate = "RC9";

      if (qualificationSet === "candidate-20261104-rc10") {
        candidate = "RC10";
      } else if (qualificationSet === "candidate-20261104-rc11") {
        candidate = "RC11";
      } else if (qualificationSet === m5QualificationSet) {
        candidate = "RC12";
      }

      throw new Error(`${candidate}_PROVISION_REQUIRES_20_GIB_FREE`);
    }
  }

  await inspectReferenceDockerHost();
  if (qualificationSet === m5QualificationSet) {
    const prefix = `pqe-pro-${name}-${target.id}`;
    const existingContainers = command("docker", [
      "ps",
      "--all",
      "--filter",
      `name=^/${prefix}$`,
      "--format",
      "{{.ID}}",
    ]);
    const existingVolumes = command("docker", ["volume", "ls", "--format", "{{.Name}}"]).split(
      "\n",
    );
    if (
      existingContainers ||
      existingVolumes.some((value) => value === `${prefix}-data` || value === `${prefix}-tls`)
    ) {
      throw new Error("M5_PROFILE_PREEXISTING_PHYSICAL_TARGET");
    }
    await new Promise((resolvePort, rejectPort) => {
      const server = createServer();
      server.once("error", rejectPort);
      server.listen({ host: "127.0.0.1", port: selected.port, exclusive: true }, () => {
        server.close((error) => (error ? rejectPort(error) : resolvePort()));
      });
    });
  }
  await mkdir(path, { recursive: true, mode: 0o700 });
  const id = target.id ?? randomUUID();
  const ownerPassword = randomBytes(24).toString("hex");
  const readerPassword = randomBytes(24).toString("hex");
  await writeFile(join(path, "owner-password"), ownerPassword, { flag: "wx", mode: 0o600 });
  command("openssl", certificateAuthorityArguments(path));
  if (!new X509Certificate(await readFile(join(path, "ca.crt"))).ca) {
    throw new Error("PRO_PROFILE_CERTIFICATE_AUTHORITY_REQUIRED");
  }
  command("openssl", [
    "req",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-subj",
    "/CN=localhost",
    "-keyout",
    join(path, "server.key"),
    "-out",
    join(path, "server.csr"),
  ]);
  await writeFile(
    join(path, "tls.ext"),
    "subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n",
    { flag: "wx", mode: 0o600 },
  );
  command("openssl", [
    "x509",
    "-req",
    "-days",
    "30",
    "-in",
    join(path, "server.csr"),
    "-CA",
    join(path, "ca.crt"),
    "-CAkey",
    join(path, "ca.key"),
    "-CAcreateserial",
    "-extfile",
    join(path, "tls.ext"),
    "-out",
    join(path, "server.crt"),
  ]);
  const prefix = `pqe-pro-${name}-${id}`;
  for (const suffix of ["data", "tls"]) {
    command("docker", ["volume", "create", ...labels(name, id), `${prefix}-${suffix}`]);
  }
  command("docker", [
    "run",
    "--rm",
    ...labels(name, id),
    "--network",
    "none",
    "--mount",
    `type=bind,src=${path},dst=/input,readonly`,
    "--mount",
    `type=volume,src=${prefix}-tls,dst=/tls`,
    selected.image,
    "sh",
    "-ceu",
    "cp /input/server.key /input/server.crt /input/owner-password /tls/; chown postgres:postgres /tls/*; chmod 600 /tls/*",
  ]);
  const containerId = command("docker", [
    "create",
    "--name",
    prefix,
    ...labels(name, id),
    "--memory",
    String(resources.Memory),
    "--memory-swap",
    String(resources.MemorySwap),
    "--shm-size",
    String(resources.ShmSize),
    "--cpus",
    String(resources.NanoCpus / 1000000000),
    "--restart",
    "no",
    "--publish",
    `127.0.0.1:${selected.port}:5432`,
    "--mount",
    `type=volume,src=${prefix}-data,dst=${target.dataMountPath}`,
    "--mount",
    `type=volume,src=${prefix}-tls,dst=/pqe-tls,readonly`,
    "--env",
    `PGDATA=${target.dataDirectory}`,
    "--env",
    "POSTGRES_USER=pqe_pro_owner",
    "--env",
    `POSTGRES_DB=${selected.database}`,
    "--env",
    "POSTGRES_PASSWORD_FILE=/pqe-tls/owner-password",
    selected.image,
    "postgres",
    "-c",
    "ssl=on",
    "-c",
    "ssl_cert_file=/pqe-tls/server.crt",
    "-c",
    "ssl_key_file=/pqe-tls/server.key",
    "-c",
    "ssl_min_protocol_version=TLSv1.2",
    "-c",
    "max_connections=64",
    "-c",
    "fsync=on",
    "-c",
    "full_page_writes=on",
    "-c",
    "synchronous_commit=on",
    "-c",
    `wal_sync_method=${settings.walSyncMethod}`,
    "-c",
    `wal_init_zero=${settings.walInitZero}`,
    "-c",
    `wal_recycle=${settings.walRecycle}`,
    "-c",
    `shared_buffers=${settings.sharedBuffers}`,
    "-c",
    `wal_buffers=${settings.walBuffers}`,
    "-c",
    `track_io_timing=${settings.trackIoTiming}`,
    "-c",
    `track_wal_io_timing=${settings.trackWalIoTiming}`,
    "-c",
    `commit_delay=${settings.commitDelayUs}`,
    "-c",
    `commit_siblings=${settings.commitSiblings}`,
    "-c",
    "work_mem=1MB",
  ]);
  const manifest = {
    version: 1,
    project,
    name,
    id,
    containerId,
    image: selected.image,
    port: selected.port,
    database: selected.database,
    ownerPassword,
    readerPassword,
    directory: path,
    qualificationSet,
  };
  await writeFile(manifestFile, JSON.stringify(manifest, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  return { manifest, created: true };
}
async function up(name) {
  const { manifest, created } = await create(name);
  const state = inspect(manifest);
  if (!state.State.Running) {
    command("docker", ["start", manifest.containerId]);
  }
  let connected = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    const client = new Client({
      ...(await connectionConfig(name, "pqe_pro_owner")),
      connectionTimeoutMillis: 250,
    });
    try {
      await client.connect();
      connected = true;
    } catch {
      /* A bounded bootstrap readiness observation, not business retry. */
    } finally {
      await client.end();
    }
    if (connected) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!connected) {
    throw new Error("PRO_PROFILE_START_TIMEOUT");
  }
  const client = new Client(await connectionConfig(name, "pqe_pro_owner"));
  try {
    await client.connect();
    if (qualificationSet === m5QualificationSet) {
      if (created) {
        await publishM5ProfileSeal(name, manifest, client, command);
      } else {
        await verifyM5ProfileSeal(name, manifest, client, command);
      }
    }
    const identityTable = (
      await client.query("SELECT to_regclass('pqe_meta.identity') AS relation")
    ).rows[0].relation;
    if (identityTable) {
      await guardProfile(name);
      return;
    }
    await client.query("BEGIN");
    await client.query(
      "CREATE SCHEMA pqe_meta; CREATE TABLE pqe_meta.identity(singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),server_id uuid NOT NULL)",
    );
    await client.query("INSERT INTO pqe_meta.identity(server_id) VALUES($1)", [manifest.id]);
    if (!/^[a-f0-9]{48}$/u.test(manifest.readerPassword)) {
      throw new Error("INVALID_BOOTSTRAP_SECRET");
    }
    await client.query(
      `CREATE ROLE pqe_pro_reader LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${manifest.readerPassword}'`,
    );
    await client.query(
      "ALTER ROLE pqe_pro_reader SET default_transaction_read_only=on; REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA pqe_meta TO pqe_pro_reader; GRANT SELECT ON pqe_meta.identity TO pqe_pro_reader",
    );
    if (name !== "control") {
      await client.query(await readFile(resolve("tests/pro/source-schema.sql"), "utf8"));
    } else {
      for (const role of ["pqe_control_writer", "pqe_provider_writer"]) {
        const roleFile = join(manifest.directory, `${role}.json`);
        let password;
        if (await exists(roleFile)) {
          const stored = z
            .strictObject({
              serverId: z.literal(manifest.id),
              role: z.literal(role),
              password: z.string().regex(/^[a-f0-9]{48}$/u),
            })
            .parse(JSON.parse(await readFile(roleFile, "utf8")));
          password = stored.password;
        } else {
          password = randomBytes(24).toString("hex");
          await writeFile(
            roleFile,
            JSON.stringify({ serverId: manifest.id, role, password }) + "\n",
            { mode: 0o600, flag: "wx" },
          );
        }
        await client.query(
          `CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`,
        );
      }
      await client.query(await readFile(resolve("tests/pro/control-schema.sql"), "utf8"));
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
  await guardProfile(name);
}
export async function main(commandName, name) {
  if (!Object.hasOwn(profiles, name) || !["up", "status", "down"].includes(commandName)) {
    throw new Error("Use profiles.mjs up|status|down pg17|pg18|control");
  }
  requireExplicitQualificationSet();
  await inspectReferenceDockerHost();
  if (commandName === "up") {
    await up(name);
  } else {
    const manifest = await readProfile(name);
    inspect(manifest);
    if (commandName === "down") {
      await guardProfile(name);
      command("docker", ["stop", "--time", "10", manifest.containerId]);
    } else {
      await guardProfile(name);
    }
  }
  process.stdout.write(`[pqe] owned ${qualificationSet}/${name} ${commandName} completed\n`);
}
if (process.argv[1] === new URL(import.meta.url).pathname) {
  await main(process.argv[2], process.argv[3]);
}
