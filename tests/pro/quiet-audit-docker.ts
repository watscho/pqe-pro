import {
  qualificationDockerArguments,
  m5QualificationSet,
  m5DockerTarget,
} from "../../scripts/qualification/docker-host.mjs";
import { activeQualification } from "./active-qualification.ts";
import { readM5ProfileSeal } from "../../scripts/qualification/m5-profile-seal.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { profileTarget, profileSettings, parseProfileResources } from "./profiles.mjs";
import {
  quietAuditLimits,
  type QuietAuditContainerState,
  type QuietAuditCustody,
  type QuietAuditDocker,
  type QuietAuditFile,
  type QuietAuditFileStat,
  type QuietAuditHelper,
  type QuietAuditProfile,
  type QuietAuditTarget,
} from "./quiet-audit-contracts.ts";
import {
  quietAuditDecodeFile,
  quietAuditDigest,
  quietAuditFileProgram,
  quietAuditFileStatSchema,
  quietAuditOffConfig,
} from "./quiet-audit-docker-files.ts";

export { quietAuditOffConfig } from "./quiet-audit-docker-files.ts";

const profileSchema = z.enum(["control", "pg18"]);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const imageId = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const boundedText = z.string().min(1).max(1024);
const retainedRc7Pins = Object.freeze({
  control: Object.freeze({
    serverId: "24dc324b-e641-4987-94a5-f220604f3967",
    containerId: "f9f58150161d4dd50d4bddf1dfdd362cfa268047e2c9610b5d3544c43023e5b2",
    imageId: "sha256:b8faeff7712663c2773a190181e1246e37e364b887611c04658c28b44e2408fe",
    port: 59332,
    version: 170011,
  }),
  pg18: Object.freeze({
    serverId: "f7874d79-8f65-41a8-ba36-ddc0347fb9a8",
    containerId: "f6466972c57e7b716a967b43df5abdc4768c35eaecea249a60daa6039769d95d",
    imageId: "sha256:edb0c08dc33befd0262ab3b5cf1c4f3f8cfd8b09e88c05b45adee29d6761ddb6",
    port: 58332,
    version: 180006,
  }),
});
const approvedRc8Pins = Object.freeze({
  control: Object.freeze({
    serverId: "9f66be2f-dc43-400b-9f05-e8fa4fea0a3a",
    containerId: "7718b9a8128239dc816efee2ecefc457398def1c131752debbd09e9eacfa6d53",
    imageId: "sha256:b8faeff7712663c2773a190181e1246e37e364b887611c04658c28b44e2408fe",
    port: 61432,
    version: 170011,
  }),
  pg18: Object.freeze({
    serverId: "ee28a698-e654-4d23-8905-1f8e8046926c",
    containerId: "d60578e914be3cbaf3d615a6512cf887887f54955b54f9c8a5dfa8c599a8433a",
    imageId: "sha256:edb0c08dc33befd0262ab3b5cf1c4f3f8cfd8b09e88c05b45adee29d6761ddb6",
    port: 60432,
    version: 180006,
  }),
});
const approvedRc9Pins = Object.freeze({
  control: Object.freeze({
    serverId: "142af6a2-6108-4140-b9ae-cc601a10bc5c",
    containerId: "7488dee96659f381a2d16a50e69445559ba70a2d1ae163671e8f1f585000088c",
    imageId: "sha256:b8faeff7712663c2773a190181e1246e37e364b887611c04658c28b44e2408fe",
    port: 61532,
    version: 170011,
  }),
  pg18: Object.freeze({
    serverId: "961b2ae9-f843-46fa-bb8b-a965341797ee",
    containerId: "42c5a2ce7e2752de8fce1ef91933428c301385b677e7fdd07cf2783d70db4a2c",
    imageId: "sha256:edb0c08dc33befd0262ab3b5cf1c4f3f8cfd8b09e88c05b45adee29d6761ddb6",
    port: 60532,
    version: 180006,
  }),
});

const approvedRc10Pins = Object.freeze({
  control: Object.freeze({
    serverId: "2a966180-ae38-430f-9fe5-30bb89bafabc",
    containerId: "df2d99134da9b7692a02339f7169d4f31b684227067fe4064fc4bd2397cba69a",
    imageId: "sha256:b8faeff7712663c2773a190181e1246e37e364b887611c04658c28b44e2408fe",
    port: 61632,
    version: 170011,
  }),
  pg18: Object.freeze({
    serverId: "a552d7b2-6110-4171-8594-354165e012f5",
    containerId: "3e608a5bdfb32e8d1c4328a54dad08aa48621c27a553e59b316efba0b7770103",
    imageId: "sha256:edb0c08dc33befd0262ab3b5cf1c4f3f8cfd8b09e88c05b45adee29d6761ddb6",
    port: 60632,
    version: 180006,
  }),
});

const approvedRc11Pins = Object.freeze({
  control: Object.freeze({
    serverId: "113b240a-970f-4fdb-b25f-7930f09d2111",
    containerId: "4967f6f479035d39a25e31ba71ad4da80f853cc14eacedfaf9223c61710b1b0c",
    imageId: "sha256:b8faeff7712663c2773a190181e1246e37e364b887611c04658c28b44e2408fe",
    port: 61732,
    version: 170011,
  }),
  pg18: Object.freeze({
    serverId: "6d0e5e4c-e2e3-4c62-98aa-d7b63aa1834e",
    containerId: "70be446022451be2b299a0b613000c660c037936d3c333ca39f981374fdab19a",
    imageId: "sha256:edb0c08dc33befd0262ab3b5cf1c4f3f8cfd8b09e88c05b45adee29d6761ddb6",
    port: 60732,
    version: 180006,
  }),
});

function selectedPins() {
  if (activeQualification.qualificationSet === "candidate-20261104-rc11") {
    return approvedRc11Pins;
  }

  if (activeQualification.qualificationSet === "candidate-20261104-rc10") {
    return approvedRc10Pins;
  }

  if (activeQualification.qualificationSet === "candidate-20261101-rc9") {
    return approvedRc9Pins;
  }

  if (activeQualification.qualificationSet === "candidate-20261031-rc8") {
    return approvedRc8Pins;
  }

  return retainedRc7Pins;
}

async function profilePins(profile: QuietAuditProfile) {
  if (activeQualification.qualificationSet === m5QualificationSet) {
    const seal = await readM5ProfileSeal(profile);
    return {
      serverId: seal.serverId,
      containerId: seal.containerId,
      imageId: seal.imageId,
      port: seal.port,
      version: seal.postgresVersion,
    };
  }

  return selectedPins()[profile];
}

const mountSchema = z.object({
  Type: z.literal("volume"),
  Name: boundedText,
  Destination: boundedText,
  RW: z.boolean(),
});
const stateSchema = z.object({
  Running: z.boolean(),
  Paused: z.literal(false),
  Restarting: z.literal(false),
  OOMKilled: z.literal(false),
  Dead: z.literal(false),
  Pid: z.number().int().nonnegative(),
  StartedAt: z.string().max(64),
  FinishedAt: z.string().max(64),
  ExitCode: z.number().int(),
});
const resourceFields = Object.freeze([
  "NanoCpus",
  "Memory",
  "MemorySwap",
  "CpuPeriod",
  "CpuQuota",
  "CpuShares",
  "CpusetCpus",
  "PidsLimit",
  "ShmSize",
  "PortBindings",
  "NetworkMode",
  "ReadonlyRootfs",
  "Privileged",
  "CapAdd",
  "CapDrop",
  "SecurityOpt",
  "Devices",
  "DeviceRequests",
  "RestartPolicy",
]);
const hostSchema = z.object({
  NanoCpus: z.number().int(),
  Memory: z.number().int(),
  MemorySwap: z.number().int(),
  CpuPeriod: z.number().int(),
  CpuQuota: z.number().int(),
  CpuShares: z.number().int(),
  CpusetCpus: z.string().max(64),
  PidsLimit: z.number().int().nullable(),
  ShmSize: z.number().int(),
  PortBindings: z
    .record(
      z.string(),
      z
        .array(
          z.strictObject({
            HostIp: z.string().max(128),
            HostPort: z.string().max(16),
          }),
        )
        .nullable(),
    )
    .nullable(),
  NetworkMode: z.string().max(128),
  ReadonlyRootfs: z.boolean(),
  Privileged: z.boolean(),
  CapAdd: z.array(z.string().max(64)).max(64).nullable(),
  CapDrop: z.array(z.string().max(64)).max(64).nullable(),
  SecurityOpt: z.array(z.string().max(256)).max(16).nullable(),
  Devices: z.array(z.unknown()).max(0),
  DeviceRequests: z.array(z.unknown()).max(0).nullable(),
  RestartPolicy: z.object({ Name: z.literal("no"), MaximumRetryCount: z.literal(0) }),
});
const containerSchema = z.strictObject({
  Id: digest,
  Image: imageId,
  Name: boundedText,
  Config: z.strictObject({
    Image: boundedText,
    Labels: z.record(z.string().max(128), z.string().max(1024)),
    Env: z.array(z.string().max(1024)).max(2),
    User: z.string().max(128),
    Entrypoint: z.array(z.string().max(256)).max(8).nullable(),
    Cmd: z.array(z.string().max(1024)).max(64).nullable(),
  }),
  State: stateSchema,
  HostConfig: hostSchema,
  Mounts: z.array(mountSchema).max(4),
});
type Container = z.infer<typeof containerSchema>;
const containerFormat =
  '{"Id":{{json .Id}},"Image":{{json .Image}},"Name":{{json .Name}},' +
  '"Config":{"Image":{{json .Config.Image}},"Labels":{{json .Config.Labels}},' +
  '"User":{{json .Config.User}},"Entrypoint":{{json .Config.Entrypoint}},"Cmd":{{json .Config.Cmd}},' +
  '"Env":[{{$separator := ""}}{{range .Config.Env}}{{if eq (index (split . "=") 0) "PGDATA"}}' +
  '{{$separator}}{{json .}}{{$separator = ","}}{{end}}{{end}}]},"State":{{json .State}},"HostConfig":{' +
  resourceFields.map((field) => `"${field}":{{json .HostConfig.${field}}}`).join(",") +
  '},"Mounts":[{{range $index, $mount := .Mounts}}{{if $index}},{{end}}' +
  '{"Type":{{json $mount.Type}},"Name":{{json $mount.Name}},' +
  '"Destination":{{json $mount.Destination}},"RW":{{json $mount.RW}}}{{end}}]}';
const byteReply = z.strictObject({ base64: z.string().max(87384) });
const ambientOverrides = Object.freeze([
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
  "DOCKER_TLS",
  "DOCKER_CONFIG",
  "DOCKER_API_VERSION",
  "DOCKER_DEFAULT_PLATFORM",
  "DOCKER_CUSTOM_HEADERS",
]);
const profileModule = new URL("./profiles.mjs", import.meta.url).href;
const resourceModule = new URL(
  "../../scripts/qualification/postgres-resources.mjs",
  import.meta.url,
).href;
// The existing guard uses synchronous Docker inspection. A bounded owned child prevents it
// blocking the restoration owner; only a public projection can cross this child's stdout.
const profileGuardProgram = `
import { Client } from 'pg';
import { guardProfile, connectionConfig, parseProfileSettings } from ${JSON.stringify(profileModule)};
import { postgresProfileSettingsColumns } from ${JSON.stringify(resourceModule)};
let client;
try {
  const profile = process.argv[1];
  if (profile !== 'control' && profile !== 'pg18') {
    throw new Error('REFUSED');
  }
  const manifest = await guardProfile(profile);
  client = new Client({...(await connectionConfig(profile, 'pqe_pro_owner')),
    application_name:'pqe.quiet.pin',connectionTimeoutMillis:2000,statement_timeout:1000,query_timeout:1500,
    options:'-c default_transaction_read_only=on -c lock_timeout=500 -c idle_in_transaction_session_timeout=2000 -c transaction_timeout=10000 -c timezone=UTC'});
  client.on('error', () => {});
  await client.connect();
  const row = (await client.query("SELECT current_database() AS database,current_setting('server_version_num')::integer AS version,(SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS id,pg_postmaster_start_time()::text AS started_at,current_setting('autovacuum') AS autovacuum,current_setting('data_directory') AS pg_data,current_setting('config_file') AS config_file,"+postgresProfileSettingsColumns)).rows[0];
  const settings = parseProfileSettings(profile,row);
  await client.end();
  client = undefined;
  process.stdout.write(JSON.stringify({profile:manifest.name,qualificationSet:manifest.qualificationSet,
    serverId:manifest.id,containerId:manifest.containerId,image:manifest.image,port:manifest.port,
    database:row.database,version:row.version,observedServerId:row.id,
    startedAt:row.started_at,autovacuum:row.autovacuum,pgData:row.pg_data,configFile:row.config_file,settings}));
} catch {
  if (client) {
    try {
      await client.end();
    } catch {
      // The owner observes the original child exit and repeats the external census.
    }
  }
  process.stderr.write('QUIET_AUDIT_PIN_GUARD_UNCONFIRMED');
  process.exitCode = 1;
}
`;

function storageGuard(
  value: unknown,
): value is (profile: QuietAuditProfile, manifest: unknown, container: unknown) => unknown {
  return typeof value === "function";
}
function remaining(deadline: number): number {
  const value = Math.ceil(deadline - performance.now());
  assert.ok(value > 0, "QUIET_AUDIT_DOCKER_DEADLINE");
  return Math.min(quietAuditLimits.helperCommandMs, value);
}
function publicState(container: Container): QuietAuditContainerState {
  return Object.freeze({
    running: container.State.Running,
    pid: container.State.Pid,
    startedAt: container.State.StartedAt,
    finishedAt: container.State.FinishedAt,
    exitCode: container.State.ExitCode,
  });
}
function staticContainer(container: Container) {
  return {
    Id: container.Id,
    Image: container.Image,
    Name: container.Name,
    Config: container.Config,
    HostConfig: container.HostConfig,
    Mounts: [...container.Mounts].sort((left, right) => left.Name.localeCompare(right.Name)),
  };
}
function helperLabels(target: QuietAuditTarget, runId: string, mode: QuietAuditHelper["mode"]) {
  return {
    "org.pqe.project": "progressive-query-engine",
    "org.pqe.role": "quiet-audit-helper",
    "org.pqe.qualification_set": activeQualification.qualificationSet,
    "org.pqe.profile": target.profile,
    "org.pqe.identity": target.serverId,
    "org.pqe.quiet_run": runId,
    "org.pqe.target_container": target.containerId,
    "org.pqe.helper_mode": mode,
  };
}
function decodeBytes(raw: unknown, length?: number): Buffer {
  const reply = byteReply.parse(raw);
  const bytes = Buffer.from(reply.base64, "base64");
  assert.equal(bytes.toString("base64"), reply.base64, "QUIET_AUDIT_BYTES_ENCODING");
  assert.ok(bytes.length <= quietAuditLimits.configBytes, "QUIET_AUDIT_BYTES_LIMIT");
  if (length !== undefined) {
    assert.equal(bytes.length, length, "QUIET_AUDIT_BYTES_LENGTH");
  }
  return bytes;
}

/** Exact manifest-bound rc7/rc8 custody port. Every subprocess is bounded and its original close is observed. */
export class Rc7QuietAuditDocker implements QuietAuditDocker {
  readonly #custody: QuietAuditCustody;
  readonly #helpers = new Map<string, QuietAuditHelper>();
  readonly #fenced = new Map<
    string,
    { readonly helper: QuietAuditHelper; readonly state: QuietAuditContainerState }
  >();
  readonly #fencing = new Set<string>();
  readonly #busy = new Set<string>();
  readonly #uncertain = new Set<string>();
  readonly #pending = new Map<string, Promise<Buffer>>();
  readonly #segments = new Map<string, { helperId: string; path: string; offset: number }>();
  #observations = 0;

  constructor(custody: QuietAuditCustody) {
    z.uuid().parse(custody.runId);
    digest.parse(custody.sourceSha256);
    assert.equal(process.versions.node.split(".")[0], "24", "QUIET_AUDIT_NODE_24_REQUIRED");
    this.#custody = custody;
  }

  #observation(): void {
    assert.ok(
      this.#observations < quietAuditLimits.maximumObservations,
      "QUIET_AUDIT_OBSERVATION_LIMIT",
    );
    this.#observations++;
  }

  async #stage<T>(
    stage: string,
    action: (deadline: number) => Promise<T>,
    limit: number = quietAuditLimits.helperCommandMs,
  ): Promise<T> {
    try {
      this.#observation();
      await this.#custody.check();
      return await action(performance.now() + limit);
    } catch {
      try {
        await this.#custody.record("docker-operation-failed", {
          stage,
          code: "QUIET_AUDIT_DOCKER_UNCONFIRMED",
        });
      } catch {
        // Evidence persistence failure still fails closed, without exposing its raw error.
      }
      throw new Error(`QUIET_AUDIT_DOCKER_${stage.toUpperCase()}_UNCONFIRMED`);
    }
  }

  async #command(
    name: string,
    args: readonly string[],
    deadline: number,
    input?: Buffer,
  ): Promise<Buffer> {
    const timeout = remaining(deadline);
    assert.ok(
      input === undefined || input.length <= quietAuditLimits.outputBytes,
      "QUIET_AUDIT_INPUT_LIMIT",
    );
    const ownsGroup = name === process.execPath;
    const result = await new Promise<{
      output: Buffer;
      failed: boolean;
      code: number | null;
      signal: NodeJS.Signals | null;
      pid: number | undefined;
      timedOut: boolean;
      stderrPresent: boolean;
      outputExceeded: boolean;
    }>((resolve) => {
      const child = spawn(
        name,
        name === "docker" ? qualificationDockerArguments(args) : [...args],
        {
          stdio: ["pipe", "pipe", "pipe"],
          detached: ownsGroup,
        },
      );
      const output: Buffer[] = [];
      let bytes = 0;
      let failed = false;
      let timedOut = false;
      let stderrPresent = false;
      let outputExceeded = false;
      const stop = () => {
        failed = true;
        if (
          ownsGroup &&
          child.pid !== undefined &&
          child.exitCode === null &&
          child.signalCode === null
        ) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            // Positive group absence is independently checked after the original closes.
          }
        }
        child.kill("SIGKILL");
      };
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeout);
      child.on("error", stop);
      child.stdin.on("error", stop);
      child.stdout.on("error", stop);
      child.stderr.on("error", stop);
      child.stdout.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > quietAuditLimits.outputBytes) {
          outputExceeded = true;
          stop();
        } else {
          output.push(chunk);
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        stderrPresent = chunk.length > 0 || stderrPresent;
        outputExceeded = bytes > quietAuditLimits.outputBytes || outputExceeded;
        // Warnings are also failures, including pg_controldata CRC/layout warnings.
        stop();
      });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({
          output: Buffer.concat(output),
          failed,
          code,
          signal,
          pid: child.pid,
          timedOut,
          stderrPresent,
          outputExceeded,
        });
      });
      child.stdin.end(input);
    });
    if (ownsGroup && result.pid !== undefined) {
      const group = result.pid;
      const absent = () => {
        try {
          process.kill(-group, 0);
          return false;
        } catch (error) {
          return (
            error instanceof Error &&
            Object.getOwnPropertyDescriptor(error, "code")?.value === "ESRCH"
          );
        }
      };
      if (!absent()) {
        // Never signal a PID/group after its tracked owner has exited: reuse is
        // possible. Failure already killed the group while that owner was live.
        for (let count = 0; count < quietAuditLimits.maximumObservations && !absent(); count++) {
          this.#observation();
          await new Promise<void>((resolve) =>
            setTimeout(resolve, Math.min(25, remaining(deadline))),
          );
        }
      }
      assert.equal(absent(), true, "QUIET_AUDIT_GUARD_CHILD_GROUP_RETAINED");
    }
    if (result.failed || result.code !== 0 || result.signal !== null) {
      await this.#custody.record("docker-command-failed", {
        kind: ownsGroup ? "profile_guard" : "docker",
        code: result.code,
        signal: result.signal,
        timedOut: result.timedOut,
        stderrPresent: result.stderrPresent,
        outputExceeded: result.outputExceeded,
      });
      throw new Error("QUIET_AUDIT_COMMAND_UNCONFIRMED");
    }
    return result.output;
  }

  async #daemon(deadline: number, expected?: string): Promise<{ endpoint: string; id: string }> {
    assert.equal(
      process.env.PQE_PRO_QUALIFICATION_SET,
      activeQualification.qualificationSet,
      "QUIET_AUDIT_SET",
    );
    for (const name of ambientOverrides) {
      assert.equal(Object.hasOwn(process.env, name), false, "QUIET_AUDIT_AMBIENT_DOCKER_OVERRIDE");
    }
    const raw: unknown = JSON.parse(
      (
        await this.#command(
          "docker",
          ["context", "inspect", "--format", "{{json .Endpoints.docker.Host}}"],
          deadline,
        )
      ).toString("utf8"),
    );
    const endpoint = z
      .string()
      .min(10)
      .max(512)
      .regex(/^unix:\/\/\/[^\s]+$/u)
      .parse(raw);
    const hasControlCharacter = Array.from(endpoint).some((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127;
    });

    assert.equal(hasControlCharacter, false, "QUIET_AUDIT_DOCKER_ENDPOINT_CONTROL_CHARACTER");

    const id = z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9:_-]+$/u)
      .parse(
        (
          await this.#command(
            "docker",
            ["--host", endpoint, "info", "--format", "{{.ID}}"],
            deadline,
          )
        )
          .toString("utf8")
          .trim(),
      );
    if (expected !== undefined) {
      assert.equal(id, expected, "QUIET_AUDIT_DAEMON_DRIFT");
    }
    if (activeQualification.qualificationSet === m5QualificationSet) {
      assert.equal(endpoint, m5DockerTarget.endpoint, "QUIET_AUDIT_M5_ENDPOINT");
      assert.equal(id, m5DockerTarget.runtimeId, "QUIET_AUDIT_M5_DAEMON");
    }
    return { endpoint, id };
  }

  async #docker(
    args: readonly string[],
    deadline: number,
    daemonId?: string,
    input?: Buffer,
  ): Promise<Buffer> {
    const daemon = await this.#daemon(deadline, daemonId);
    return await this.#command("docker", ["--host", daemon.endpoint, ...args], deadline, input);
  }

  async #inspect(id: string, deadline: number, daemonId: string): Promise<Container> {
    digest.parse(id);
    const raw: unknown = JSON.parse(
      (
        await this.#docker(["inspect", "--format", containerFormat, id], deadline, daemonId)
      ).toString("utf8"),
    );
    const container = containerSchema.parse(raw);
    assert.equal(container.Id, id, "QUIET_AUDIT_CONTAINER_ID");
    return container;
  }

  async #validateTarget(target: QuietAuditTarget): Promise<void> {
    const profile = profileSchema.parse(target.profile);
    const fixed = await profilePins(profile);
    const factory = profileTarget(profile);
    assert.equal(
      target.qualificationSet,
      activeQualification.qualificationSet,
      "QUIET_AUDIT_TARGET_SET",
    );
    assert.equal(factory.qualificationSet, target.qualificationSet, "QUIET_AUDIT_FACTORY_SET");
    assert.equal(factory.id, fixed.serverId, "QUIET_AUDIT_FACTORY_ID");
    assert.equal(factory.port, fixed.port, "QUIET_AUDIT_FACTORY_PORT");
    assert.equal(target.serverId, fixed.serverId, "QUIET_AUDIT_TARGET_ID");
    assert.equal(target.containerId, fixed.containerId, "QUIET_AUDIT_TARGET_CONTAINER");
    assert.equal(target.imageId, fixed.imageId, "QUIET_AUDIT_TARGET_IMAGE");
    assert.equal(target.imageDigest, factory.image, "QUIET_AUDIT_IMAGE_REFERENCE");
    assert.equal(target.architecture, "arm64", "QUIET_AUDIT_IMAGE_ARCHITECTURE");
    assert.equal(
      target.volumeName,
      `pqe-pro-${profile}-${fixed.serverId}-data`,
      "QUIET_AUDIT_VOLUME_NAME",
    );
    assert.equal(target.volumeMount, factory.dataMountPath, "QUIET_AUDIT_VOLUME_DESTINATION");
    assert.equal(target.pgData, factory.dataDirectory, "QUIET_AUDIT_PGDATA");
    assert.equal(target.dataRelativePath, "pqe-data", "QUIET_AUDIT_DATA_RELATIVE_PATH");
    assert.equal(
      target.configPath,
      `${factory.dataDirectory}/postgresql.auto.conf`,
      "QUIET_AUDIT_CONFIG_PATH",
    );
    assert.equal(
      target.settingsSha256,
      quietAuditDigest(JSON.stringify(profileSettings(profile))),
      "QUIET_AUDIT_SETTINGS_HASH",
    );
    digest.parse(target.storageSha256);
    digest.parse(target.containerSha256);
    boundedText.parse(target.daemonId);
    assert.equal(
      quietAuditDigest(target.originalConfig.bytes),
      target.originalConfig.sha256,
      "QUIET_AUDIT_ORIGINAL_HASH",
    );
    assert.equal(
      target.originalConfig.bytes.length,
      target.originalConfig.size,
      "QUIET_AUDIT_ORIGINAL_SIZE",
    );
    quietAuditFileStatSchema.parse({
      size: target.originalConfig.size,
      uid: target.originalConfig.uid,
      gid: target.originalConfig.gid,
      mode: target.originalConfig.mode,
      regular: true,
      symbolicLink: false,
    });
    assert.ok(
      target.originalConfig.size <= quietAuditLimits.configBytes,
      "QUIET_AUDIT_ORIGINAL_LIMIT",
    );
    this.#validateElf(target.postgresElf);
  }

  async #assertTarget(target: QuietAuditTarget, deadline: number): Promise<Container> {
    await this.#validateTarget(target);
    const container = await this.#inspect(target.containerId, deadline, target.daemonId);
    assert.equal(container.Image, target.imageId, "QUIET_AUDIT_SERVICE_IMAGE");
    assert.equal(container.Config.Image, target.imageDigest, "QUIET_AUDIT_SERVICE_IMAGE_REFERENCE");
    assert.deepEqual(
      container.Config.Env,
      [`PGDATA=${target.pgData}`],
      "QUIET_AUDIT_SERVICE_PGDATA",
    );
    for (const [name, expected] of Object.entries({
      "org.pqe.project": "progressive-query-engine",
      "org.pqe.profile": target.profile,
      "org.pqe.identity": target.serverId,
      "org.pqe.qualification_set": target.qualificationSet,
    })) {
      assert.equal(container.Config.Labels[name], expected, "QUIET_AUDIT_SERVICE_LABEL");
    }
    assert.deepEqual(
      container.HostConfig.PortBindings,
      {
        "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: String(profileTarget(target.profile).port) }],
      },
      "QUIET_AUDIT_SERVICE_PORT",
    );
    parseProfileResources(target.profile, container.HostConfig);
    assert.equal(container.HostConfig.Privileged, false, "QUIET_AUDIT_SERVICE_PRIVILEGED");
    assert.ok(
      container.HostConfig.CapAdd === null || container.HostConfig.CapAdd.length === 0,
      "QUIET_AUDIT_SERVICE_CAP_ADD",
    );
    const module: unknown = await import(
      new URL("./postgres-restore-storage.mjs", import.meta.url).href
    );
    assert.ok(typeof module === "object" && module !== null, "QUIET_AUDIT_STORAGE_MODULE");
    const assertRestoreStorage: unknown = Reflect.get(module, "assertRestoreStorage");
    assert.ok(storageGuard(assertRestoreStorage), "QUIET_AUDIT_STORAGE_GUARD");
    const mounts = container.Mounts.map(({ Type, Name, Destination, RW }) => ({
      Type,
      Name,
      Destination,
      RW,
    }));
    assertRestoreStorage(
      target.profile,
      { id: target.serverId },
      { Config: { Env: container.Config.Env }, Mounts: mounts },
    );
    assert.equal(
      quietAuditDigest(
        JSON.stringify([...mounts].sort((left, right) => left.Name.localeCompare(right.Name))),
      ),
      target.storageSha256,
      "QUIET_AUDIT_STORAGE_DRIFT",
    );
    assert.equal(
      quietAuditDigest(JSON.stringify(staticContainer(container))),
      target.containerSha256,
      "QUIET_AUDIT_SERVICE_DRIFT",
    );
    return container;
  }

  async pin(rawProfile: QuietAuditProfile): Promise<QuietAuditTarget> {
    return await this.#stage("pin", async (deadline) => {
      const profile = profileSchema.parse(rawProfile);
      const factory = profileTarget(profile);
      const fixed = await profilePins(profile);
      const daemon = await this.#daemon(deadline);
      const raw: unknown = JSON.parse(
        (
          await this.#command(
            process.execPath,
            ["--input-type=module", "-e", profileGuardProgram, profile],
            deadline,
          )
        ).toString("utf8"),
      );
      const facts = z
        .strictObject({
          profile: z.literal(profile),
          qualificationSet: z.literal(activeQualification.qualificationSet),
          serverId: z.literal(fixed.serverId),
          containerId: z.literal(fixed.containerId),
          image: z.literal(factory.image),
          port: z.literal(fixed.port),
          database: z.literal(factory.database),
          version: z.literal(fixed.version),
          observedServerId: z.literal(fixed.serverId),
          startedAt: boundedText,
          autovacuum: z.literal("on"),
          pgData: z.literal(factory.dataDirectory),
          configFile: z.literal(`${factory.dataDirectory}/postgresql.conf`),
          settings: z.unknown(),
        })
        .parse(raw);
      assert.ok(Number.isFinite(Date.parse(facts.startedAt)), "QUIET_AUDIT_POSTMASTER_TIME");
      assert.deepEqual(facts.settings, profileSettings(profile), "QUIET_AUDIT_PIN_SETTINGS");
      const container = await this.#inspect(fixed.containerId, deadline, daemon.id);
      assert.equal(container.State.Running, true, "QUIET_AUDIT_PIN_NOT_RUNNING");
      assert.ok(container.State.Pid > 0, "QUIET_AUDIT_PIN_PID");
      const rawImage: unknown = JSON.parse(
        (
          await this.#docker(
            [
              "image",
              "inspect",
              "--format",
              '{"Id":{{json .Id}},"Architecture":{{json .Architecture}},"Os":{{json .Os}},"Volumes":{{json .Config.Volumes}}}',
              fixed.imageId,
            ],
            deadline,
            daemon.id,
          )
        ).toString("utf8"),
      );
      const image = z
        .strictObject({
          Id: z.literal(fixed.imageId),
          Architecture: z.literal("arm64"),
          Os: z.literal("linux"),
          Volumes: z.record(z.string(), z.strictObject({})).nullable(),
        })
        .parse(rawImage);
      assert.ok(
        Object.keys(image.Volumes ?? {}).every((path) => path === factory.dataMountPath),
        "QUIET_AUDIT_IMAGE_ANONYMOUS_VOLUME",
      );
      const fileRaw = await this.#serverFile(
        fixed.containerId,
        daemon.id,
        { op: "config", base: factory.dataDirectory },
        deadline,
      );
      const originalConfig = quietAuditDecodeFile(fileRaw);
      const postgresElf = decodeBytes(
        await this.#serverFile(fixed.containerId, daemon.id, { op: "elf" }, deadline),
        64,
      );
      this.#validateElf(postgresElf);
      quietAuditOffConfig(originalConfig, this.#custody.runId);
      const mounts = container.Mounts.map(({ Type, Name, Destination, RW }) => ({
        Type,
        Name,
        Destination,
        RW,
      })).sort((left, right) => left.Name.localeCompare(right.Name));
      const target: QuietAuditTarget = Object.freeze({
        profile,
        qualificationSet: activeQualification.qualificationSet,
        serverId: fixed.serverId,
        containerId: fixed.containerId,
        daemonId: daemon.id,
        imageId: fixed.imageId,
        imageDigest: factory.image,
        architecture: "arm64",
        volumeName: `pqe-pro-${profile}-${fixed.serverId}-data`,
        volumeMount: factory.dataMountPath,
        pgData: factory.dataDirectory,
        dataRelativePath: "pqe-data",
        configPath: `${factory.dataDirectory}/postgresql.auto.conf`,
        postmasterStartedAt: facts.startedAt,
        processStartedAt: container.State.StartedAt,
        settingsSha256: quietAuditDigest(JSON.stringify(facts.settings)),
        storageSha256: quietAuditDigest(JSON.stringify(mounts)),
        containerSha256: quietAuditDigest(JSON.stringify(staticContainer(container))),
        postgresElf,
        originalConfig,
      });
      const current = await this.#assertTarget(target, deadline);
      assert.deepEqual(current.State, container.State, "QUIET_AUDIT_PIN_PROCESS_CHANGED");
      await this.#custody.record("target-pinned", {
        profile,
        containerId: target.containerId,
        daemonId: target.daemonId,
        imageId: target.imageId,
        settingsSha256: target.settingsSha256,
        storageSha256: target.storageSha256,
        containerSha256: target.containerSha256,
        configSha256: originalConfig.sha256,
        postgresElfSha256: quietAuditDigest(postgresElf),
      });
      return target;
    });
  }

  #validateElf(bytes: Buffer): void {
    assert.equal(bytes.length, 64, "QUIET_AUDIT_ELF_LENGTH");
    assert.equal(bytes.subarray(0, 4).toString("hex"), "7f454c46", "QUIET_AUDIT_ELF_MAGIC");
    assert.equal(bytes[4], 2, "QUIET_AUDIT_ELF_CLASS");
    assert.ok(bytes[5] === 1 || bytes[5] === 2, "QUIET_AUDIT_ELF_BYTE_ORDER");
    const machine = bytes[5] === 1 ? bytes.readUInt16LE(18) : bytes.readUInt16BE(18);
    assert.equal(machine, 183, "QUIET_AUDIT_ELF_ARCHITECTURE");
  }

  async #serverFile(
    id: string,
    daemonId: string,
    request: Readonly<Record<string, unknown>>,
    deadline: number,
  ): Promise<unknown> {
    const input = Buffer.from(JSON.stringify(request));
    const bytes = await this.#docker(
      [
        "exec",
        "--interactive",
        "--user",
        "postgres",
        id,
        "/usr/bin/env",
        "-i",
        "PATH=/usr/bin:/bin",
        "LC_ALL=C",
        "/usr/bin/perl",
        "-e",
        quietAuditFileProgram,
      ],
      deadline,
      daemonId,
      input,
    );
    const raw: unknown = JSON.parse(bytes.toString("utf8"));
    return raw;
  }

  async assertTarget(target: QuietAuditTarget): Promise<QuietAuditContainerState> {
    return await this.#stage("assert_target", async (deadline) =>
      publicState(await this.#assertTarget(target, deadline)),
    );
  }

  async createHelper(
    target: QuietAuditTarget,
    mode: QuietAuditHelper["mode"],
  ): Promise<QuietAuditHelper> {
    return await this.#stage("create_helper", async (deadline) => {
      z.enum(["inspection", "configuration"]).parse(mode);
      await this.#assertTarget(target, deadline);
      assert.ok(this.#helpers.size < quietAuditLimits.maximumHelpers, "QUIET_AUDIT_HELPER_CAP");
      const labels = helperLabels(target, this.#custody.runId, mode);
      const name = `pqe-quiet-${target.profile}-${mode}-${this.#custody.runId}-${randomUUID()}`;
      const rawVolume: unknown = JSON.parse(
        (
          await this.#docker(
            [
              "volume",
              "inspect",
              "--format",
              '{"Name":{{json .Name}},"Driver":{{json .Driver}},"Scope":{{json .Scope}},"Labels":{{json .Labels}}}',
              target.volumeName,
            ],
            deadline,
            target.daemonId,
          )
        ).toString("utf8"),
      );
      const volume = z
        .strictObject({
          Name: z.literal(target.volumeName),
          Driver: z.literal("local"),
          Scope: z.literal("local"),
          Labels: z.record(z.string(), z.string()),
        })
        .parse(rawVolume);
      for (const [key, expected] of Object.entries({
        "org.pqe.project": "progressive-query-engine",
        "org.pqe.profile": target.profile,
        "org.pqe.identity": target.serverId,
        "org.pqe.qualification_set": target.qualificationSet,
      })) {
        assert.equal(volume.Labels[key], expected, "QUIET_AUDIT_VOLUME_LABEL");
      }
      await this.#custody.record("helper-create-intent", {
        profile: target.profile,
        name,
        mode,
        runId: this.#custody.runId,
        daemonId: target.daemonId,
        targetContainerId: target.containerId,
        imageId: target.imageId,
        volumeName: target.volumeName,
      });
      const args = ["create", "--pull", "never", "--name", name];
      for (const [key, value] of Object.entries(labels)) {
        args.push("--label", `${key}=${value}`);
      }
      args.push(
        "--network",
        "none",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--restart",
        "no",
        "--memory",
        String(quietAuditLimits.helperMemoryBytes),
        "--memory-swap",
        String(quietAuditLimits.helperMemoryBytes),
        "--cpus",
        "0.25",
        "--pids-limit",
        String(quietAuditLimits.helperPids),
        "--user",
        `${target.originalConfig.uid}:${target.originalConfig.gid}`,
        "--env",
        `PGDATA=${target.pgData}`,
        "--mount",
        `type=volume,src=${target.volumeName},dst=${target.volumeMount},volume-nocopy${mode === "inspection" ? ",readonly" : ""}`,
        "--entrypoint",
        "/bin/sleep",
        target.imageId,
        "infinity",
      );
      const containerId = digest.parse(
        (await this.#docker(args, deadline, target.daemonId)).toString("utf8").trim(),
      );
      const helper: QuietAuditHelper = Object.freeze({
        profile: target.profile,
        containerId,
        daemonId: target.daemonId,
        imageId: target.imageId,
        runId: this.#custody.runId,
        targetContainerId: target.containerId,
        volumeName: target.volumeName,
        mode,
      });
      this.#helpers.set(containerId, helper);
      // The independent owner must fsync this complete binding before start/exec/write.
      await this.#custody.record("helper-created", { helper });
      await this.#assertHelper(target, helper, deadline, false);
      await this.#docker(["start", helper.containerId], deadline, target.daemonId);
      await this.#assertHelper(target, helper, deadline, true);
      return helper;
    });
  }

  async #assertHelper(
    target: QuietAuditTarget,
    helper: QuietAuditHelper,
    deadline: number,
    running?: boolean,
  ): Promise<Container> {
    await this.#assertTarget(target, deadline);
    assert.equal(helper.profile, target.profile, "QUIET_AUDIT_HELPER_PROFILE");
    assert.equal(helper.daemonId, target.daemonId, "QUIET_AUDIT_HELPER_DAEMON");
    assert.equal(helper.imageId, target.imageId, "QUIET_AUDIT_HELPER_IMAGE");
    assert.equal(helper.runId, this.#custody.runId, "QUIET_AUDIT_HELPER_RUN");
    assert.equal(helper.targetContainerId, target.containerId, "QUIET_AUDIT_HELPER_TARGET");
    assert.equal(helper.volumeName, target.volumeName, "QUIET_AUDIT_HELPER_VOLUME");
    z.enum(["inspection", "configuration"]).parse(helper.mode);
    assert.notEqual(helper.containerId, target.containerId, "QUIET_AUDIT_HELPER_IS_SERVER");
    const container = await this.#inspect(helper.containerId, deadline, target.daemonId);
    assert.equal(container.Image, target.imageId, "QUIET_AUDIT_HELPER_ACTUAL_IMAGE");
    assert.equal(container.Config.Image, target.imageId, "QUIET_AUDIT_HELPER_IMAGE_REFERENCE");
    const namePrefix = `/pqe-quiet-${target.profile}-${helper.mode}-${helper.runId}-`;
    assert.ok(container.Name.startsWith(namePrefix), "QUIET_AUDIT_HELPER_NAME");
    z.uuid().parse(container.Name.slice(namePrefix.length));
    assert.deepEqual(
      container.Config.Labels,
      helperLabels(target, helper.runId, helper.mode),
      "QUIET_AUDIT_HELPER_LABELS",
    );
    assert.equal(
      container.Config.User,
      `${target.originalConfig.uid}:${target.originalConfig.gid}`,
      "QUIET_AUDIT_HELPER_USER",
    );
    assert.deepEqual(container.Config.Entrypoint, ["/bin/sleep"], "QUIET_AUDIT_HELPER_ENTRYPOINT");
    assert.deepEqual(container.Config.Cmd, ["infinity"], "QUIET_AUDIT_HELPER_IDLE_COMMAND");
    assert.deepEqual(
      container.Config.Env,
      [`PGDATA=${target.pgData}`],
      "QUIET_AUDIT_HELPER_PGDATA",
    );
    assert.deepEqual(
      container.Mounts,
      [
        {
          Type: "volume",
          Name: target.volumeName,
          Destination: target.volumeMount,
          RW: helper.mode === "configuration",
        },
      ],
      "QUIET_AUDIT_HELPER_STORAGE",
    );
    const host = container.HostConfig;
    assert.equal(host.NetworkMode, "none", "QUIET_AUDIT_HELPER_NETWORK");
    assert.equal(host.ReadonlyRootfs, true, "QUIET_AUDIT_HELPER_ROOTFS");
    assert.equal(host.Privileged, false, "QUIET_AUDIT_HELPER_PRIVILEGED");
    assert.equal(host.Memory, quietAuditLimits.helperMemoryBytes, "QUIET_AUDIT_HELPER_MEMORY");
    assert.equal(host.MemorySwap, quietAuditLimits.helperMemoryBytes, "QUIET_AUDIT_HELPER_SWAP");
    assert.equal(host.NanoCpus, quietAuditLimits.helperNanoCpus, "QUIET_AUDIT_HELPER_CPU");
    assert.equal(host.PidsLimit, quietAuditLimits.helperPids, "QUIET_AUDIT_HELPER_PIDS");
    assert.equal(host.CpuPeriod, 0, "QUIET_AUDIT_HELPER_CPU_PERIOD");
    assert.equal(host.CpuQuota, 0, "QUIET_AUDIT_HELPER_CPU_QUOTA");
    assert.equal(host.CpuShares, 0, "QUIET_AUDIT_HELPER_CPU_SHARES");
    assert.equal(host.CpusetCpus, "", "QUIET_AUDIT_HELPER_CPUSET");
    assert.ok(host.CapAdd === null || host.CapAdd.length === 0, "QUIET_AUDIT_HELPER_CAP_ADD");
    assert.deepEqual(host.CapDrop, ["ALL"], "QUIET_AUDIT_HELPER_CAP_DROP");
    assert.deepEqual(host.SecurityOpt, ["no-new-privileges"], "QUIET_AUDIT_HELPER_SECURITY");
    assert.ok(
      host.PortBindings === null || Object.keys(host.PortBindings).length === 0,
      "QUIET_AUDIT_HELPER_PORTS",
    );
    if (running !== undefined) {
      assert.equal(container.State.Running, running, "QUIET_AUDIT_HELPER_RUNNING");
    }
    return container;
  }

  async assertHelper(target: QuietAuditTarget, helper: QuietAuditHelper): Promise<void> {
    await this.#stage("assert_helper", async (deadline) => {
      await this.#assertHelper(target, helper, deadline);
    });
  }

  async #helperCommand(
    target: QuietAuditTarget,
    helper: QuietAuditHelper,
    command: readonly string[],
    input: Buffer | undefined,
    deadline: number,
  ): Promise<Buffer> {
    assert.equal(
      this.#uncertain.has(helper.containerId),
      false,
      "QUIET_AUDIT_HELPER_EXEC_UNCERTAIN",
    );
    assert.equal(this.#busy.has(helper.containerId), false, "QUIET_AUDIT_HELPER_EXEC_OVERLAP");
    assert.equal(this.#fencing.has(helper.containerId), false, "QUIET_AUDIT_HELPER_FENCING");
    this.#busy.add(helper.containerId);
    try {
      await this.#assertHelper(target, helper, deadline, true);
      await this.#custody.check();
      assert.equal(this.#fencing.has(helper.containerId), false, "QUIET_AUDIT_HELPER_FENCING");
      const original = this.#docker(
        ["exec", "--interactive", helper.containerId, ...command],
        deadline,
        helper.daemonId,
        input,
      );
      this.#pending.set(helper.containerId, original);
      const output = await original;
      await this.#assertHelper(target, helper, deadline, true);
      await this.#custody.check();
      return output;
    } catch {
      this.#uncertain.add(helper.containerId);
      throw new Error("QUIET_AUDIT_HELPER_EXEC_UNCONFIRMED");
    } finally {
      this.#pending.delete(helper.containerId);
      this.#busy.delete(helper.containerId);
    }
  }

  async #file(
    target: QuietAuditTarget,
    helper: QuietAuditHelper,
    request: Readonly<Record<string, unknown>>,
    deadline: number,
  ): Promise<unknown> {
    const bytes = await this.#helperCommand(
      target,
      helper,
      [
        "/usr/bin/env",
        "-i",
        "PATH=/usr/bin:/bin",
        "LC_ALL=C",
        "/usr/bin/perl",
        "-e",
        quietAuditFileProgram,
      ],
      Buffer.from(JSON.stringify(request)),
      deadline,
    );
    try {
      const raw: unknown = JSON.parse(bytes.toString("utf8"));
      return raw;
    } catch {
      this.#uncertain.add(helper.containerId);
      throw new Error("QUIET_AUDIT_FILE_REPLY_UNCONFIRMED");
    }
  }

  #path(target: QuietAuditTarget, helper: QuietAuditHelper, relativePath: string): void {
    if (relativePath === "postgresql.auto.conf" || relativePath === "global/pg_control") {
      return;
    }
    const segment = this.#segments.get(target.containerId);
    assert.ok(
      segment?.helperId === helper.containerId && segment.path === relativePath,
      "QUIET_AUDIT_UNPROVED_SLRU_PATH",
    );
  }

  async readControlData(target: QuietAuditTarget, helper: QuietAuditHelper): Promise<string> {
    return await this.#stage("read_control_data", async (deadline) => {
      const major = target.profile === "pg18" ? 18 : 17;
      const bytes = await this.#helperCommand(
        target,
        helper,
        [
          "/usr/bin/env",
          "-i",
          "LC_ALL=C",
          `/usr/lib/postgresql/${major}/bin/pg_controldata`,
          target.pgData,
        ],
        undefined,
        deadline,
      );
      const text = bytes.toString("utf8");
      assert.ok(text.length > 0 && !text.includes("\u0000"), "QUIET_AUDIT_CONTROL_DATA_OUTPUT");
      const matches = [
        ...text.matchAll(/^Latest checkpoint's oldestMultiXid:[ \t]+([0-9]+)[ \t]*$/gmu),
      ];
      assert.equal(matches.length, 1, "QUIET_AUDIT_CONTROL_DATA_OLDEST_MULTI");
      const oldest = Number(matches[0]?.[1]);
      assert.ok(
        Number.isSafeInteger(oldest) && oldest > 0 && oldest < 4294967296,
        "QUIET_AUDIT_CONTROL_DATA_MULTI_RANGE",
      );
      const page = Math.floor(oldest / 2048);
      const segment = Math.floor(page / 32)
        .toString(16)
        .toUpperCase()
        .padStart(4, "0");
      this.#segments.set(target.containerId, {
        helperId: helper.containerId,
        path: `pg_multixact/offsets/${segment}`,
        offset: (page % 32) * 8192 + (oldest % 2048) * 4,
      });
      return text;
    });
  }

  async statFile(
    target: QuietAuditTarget,
    helper: QuietAuditHelper,
    relativePath: string,
  ): Promise<QuietAuditFileStat> {
    return await this.#stage("stat_file", async (deadline) => {
      this.#path(target, helper, relativePath);
      return quietAuditFileStatSchema.parse(
        await this.#file(
          target,
          helper,
          { op: "stat", base: target.pgData, path: relativePath },
          deadline,
        ),
      );
    });
  }

  async readFile(
    target: QuietAuditTarget,
    helper: QuietAuditHelper,
    relativePath: string,
    offset: number,
    length: number,
  ): Promise<Buffer> {
    return await this.#stage("read_file", async (deadline) => {
      this.#path(target, helper, relativePath);
      z.number().int().nonnegative().max(262144).parse(offset);
      z.number().int().nonnegative().max(quietAuditLimits.configBytes).parse(length);
      if (relativePath.startsWith("pg_multixact/")) {
        assert.equal(
          offset,
          this.#segments.get(target.containerId)?.offset,
          "QUIET_AUDIT_SLRU_OFFSET",
        );
        assert.equal(length, 4, "QUIET_AUDIT_SLRU_READ_LENGTH");
      }
      return decodeBytes(
        await this.#file(
          target,
          helper,
          { op: "read", base: target.pgData, path: relativePath, offset, length },
          deadline,
        ),
        length,
      );
    });
  }

  #configMetadata(target: QuietAuditTarget, value: QuietAuditFile): void {
    assert.equal(value.uid, target.originalConfig.uid, "QUIET_AUDIT_CONFIG_UID");
    assert.equal(value.gid, target.originalConfig.gid, "QUIET_AUDIT_CONFIG_GID");
    assert.equal(value.mode, target.originalConfig.mode, "QUIET_AUDIT_CONFIG_MODE");
  }

  async readConfig(target: QuietAuditTarget, helper: QuietAuditHelper): Promise<QuietAuditFile> {
    return await this.#stage("read_config", async (deadline) => {
      const value = quietAuditDecodeFile(
        await this.#file(target, helper, { op: "config", base: target.pgData }, deadline),
      );
      this.#configMetadata(target, value);
      return value;
    });
  }

  async publishConfig(
    target: QuietAuditTarget,
    helper: QuietAuditHelper,
    expectedSha256: string,
    value: QuietAuditFile,
  ): Promise<QuietAuditFile> {
    return await this.#stage("publish_config", async (deadline) => {
      assert.equal(helper.mode, "configuration", "QUIET_AUDIT_CONFIG_HELPER_REQUIRED");
      const off = quietAuditOffConfig(target.originalConfig, this.#custody.runId);
      const allowed = [target.originalConfig.sha256, off.sha256];
      assert.ok(allowed.includes(digest.parse(expectedSha256)), "QUIET_AUDIT_CONFIG_EXPECTED_HASH");
      assert.ok(allowed.includes(value.sha256), "QUIET_AUDIT_CONFIG_NEW_HASH");
      assert.equal(quietAuditDigest(value.bytes), value.sha256, "QUIET_AUDIT_CONFIG_BYTES_HASH");
      assert.equal(value.size, value.bytes.length, "QUIET_AUDIT_CONFIG_VALUE_SIZE");
      const expected = value.sha256 === off.sha256 ? off : target.originalConfig;
      assert.deepEqual(value.bytes, expected.bytes, "QUIET_AUDIT_CONFIG_EXACT_BYTES");
      this.#configMetadata(target, value);
      const state = await this.#assertTarget(target, deadline);
      if (value.sha256 === off.sha256) {
        assert.equal(state.State.Running, false, "QUIET_AUDIT_OFF_REQUIRES_COLD_STOP");
        assert.equal(state.State.Pid, 0, "QUIET_AUDIT_OFF_POSTMASTER_PRESENT");
      }
      await this.#custody.record("configuration-publication-intent", {
        profile: target.profile,
        helper,
        expectedSha256,
        sha256: value.sha256,
      });
      const result = quietAuditDecodeFile(
        await this.#file(
          target,
          helper,
          {
            op: "publish",
            base: target.pgData,
            expected: expectedSha256,
            allowed,
            sha256: value.sha256,
            base64: value.bytes.toString("base64"),
            uid: value.uid,
            gid: value.gid,
            mode: value.mode,
            temp: `.postgresql.auto.conf.quiet-${this.#custody.runId}-${helper.containerId}.tmp`,
          },
          deadline,
        ),
      );
      this.#configMetadata(target, result);
      assert.equal(result.sha256, value.sha256, "QUIET_AUDIT_CONFIG_PUBLICATION_HASH");
      await this.#custody.record("configuration-published", {
        profile: target.profile,
        sha256: result.sha256,
      });
      return result;
    });
  }

  async #waitState(
    target: QuietAuditTarget,
    deadline: number,
    running: boolean,
  ): Promise<Container> {
    for (let count = 0; count < quietAuditLimits.maximumObservations; count++) {
      this.#observation();
      await this.#custody.check();
      const container = await this.#assertTarget(target, deadline);
      if (
        container.State.Running === running &&
        (running ? container.State.Pid > 0 : container.State.Pid === 0)
      ) {
        return container;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(100, remaining(deadline))));
    }
    throw new Error("QUIET_AUDIT_CONTAINER_STATE_UNCONFIRMED");
  }

  async stopClean(target: QuietAuditTarget): Promise<QuietAuditContainerState> {
    return await this.#stage(
      "stop_clean",
      async (deadline) => {
        const before = await this.#assertTarget(target, deadline);
        assert.equal(before.State.Running, true, "QUIET_AUDIT_STOP_NOT_RUNNING");
        assert.ok(before.State.Pid > 0, "QUIET_AUDIT_STOP_PID");
        assert.equal(
          before.State.StartedAt,
          target.processStartedAt,
          "QUIET_AUDIT_STOP_PROCESS_CHANGED",
        );
        const original = quietAuditDecodeFile(
          await this.#serverFile(
            target.containerId,
            target.daemonId,
            { op: "config", base: target.pgData },
            deadline,
          ),
        );
        this.#configMetadata(target, original);
        assert.equal(
          original.sha256,
          target.originalConfig.sha256,
          "QUIET_AUDIT_STOP_CONFIG_DRIFT",
        );
        const elf = decodeBytes(
          await this.#serverFile(target.containerId, target.daemonId, { op: "elf" }, deadline),
          64,
        );
        assert.deepEqual(elf, target.postgresElf, "QUIET_AUDIT_STOP_NOT_POSTGRES");
        await this.#custody.record("postgres-stop-intent", {
          profile: target.profile,
          containerId: target.containerId,
          startedAt: before.State.StartedAt,
          signal: "SIGINT",
        });
        await this.#docker(
          ["kill", "--signal", "SIGINT", target.containerId],
          deadline,
          target.daemonId,
        );
        const after = await this.#waitState(target, deadline, false);
        assert.equal(after.State.ExitCode, 0, "QUIET_AUDIT_POSTMASTER_UNCLEAN_EXIT");
        assert.ok(
          Number.isFinite(Date.parse(after.State.FinishedAt)) &&
            Date.parse(after.State.FinishedAt) >= Date.parse(before.State.StartedAt),
          "QUIET_AUDIT_POSTMASTER_EXIT_TIME",
        );
        this.#segments.delete(target.containerId);
        await this.#custody.record("postgres-clean-exit", {
          profile: target.profile,
          containerId: target.containerId,
          state: publicState(after),
        });
        return publicState(after);
      },
      quietAuditLimits.stopMs,
    );
  }

  async start(target: QuietAuditTarget): Promise<QuietAuditContainerState> {
    return await this.#stage(
      "start",
      async (deadline) => {
        const before = await this.#assertTarget(target, deadline);
        assert.equal(before.State.Running, false, "QUIET_AUDIT_START_ALREADY_RUNNING");
        assert.equal(before.State.Pid, 0, "QUIET_AUDIT_START_OLD_PID");
        await this.#custody.record("postgres-start-intent", {
          profile: target.profile,
          containerId: target.containerId,
        });
        await this.#docker(["start", target.containerId], deadline, target.daemonId);
        const after = await this.#waitState(target, deadline, true);
        assert.ok(
          Date.parse(after.State.StartedAt) > Date.parse(before.State.StartedAt),
          "QUIET_AUDIT_START_NOT_FRESH",
        );
        let postgresConfirmed = false;
        for (let count = 0; count < quietAuditLimits.maximumObservations; count++) {
          this.#observation();
          await this.#custody.check();
          try {
            const elf = decodeBytes(
              await this.#serverFile(target.containerId, target.daemonId, { op: "elf" }, deadline),
              64,
            );
            postgresConfirmed = elf.equals(target.postgresElf);
          } catch {
            // An entrypoint can still be replacing itself. This is a bounded read-only
            // observation; it neither starts a second process nor retries a mutation.
          }
          if (postgresConfirmed) {
            break;
          }
          await new Promise<void>((resolve) =>
            setTimeout(resolve, Math.min(100, remaining(deadline))),
          );
        }
        assert.equal(postgresConfirmed, true, "QUIET_AUDIT_START_POSTGRES_UNCONFIRMED");
        const confirmed = await this.#assertTarget(target, deadline);
        assert.equal(confirmed.State.Pid, after.State.Pid, "QUIET_AUDIT_START_PID_CHANGED");
        assert.equal(
          confirmed.State.StartedAt,
          after.State.StartedAt,
          "QUIET_AUDIT_START_PROCESS_CHANGED",
        );
        this.#segments.delete(target.containerId);
        await this.#custody.record("postgres-started", {
          profile: target.profile,
          containerId: target.containerId,
          state: publicState(after),
        });
        return publicState(after);
      },
      quietAuditLimits.startMs,
    );
  }

  async reload(target: QuietAuditTarget): Promise<void> {
    await this.#stage("reload", async (deadline) => {
      const before = await this.#assertTarget(target, deadline);
      assert.equal(before.State.Running, true, "QUIET_AUDIT_RELOAD_NOT_RUNNING");
      const original = quietAuditDecodeFile(
        await this.#serverFile(
          target.containerId,
          target.daemonId,
          { op: "config", base: target.pgData },
          deadline,
        ),
      );
      this.#configMetadata(target, original);
      assert.equal(
        original.sha256,
        target.originalConfig.sha256,
        "QUIET_AUDIT_RELOAD_REQUIRES_ORIGINAL_CONFIG",
      );
      const elf = decodeBytes(
        await this.#serverFile(target.containerId, target.daemonId, { op: "elf" }, deadline),
        64,
      );
      assert.deepEqual(elf, target.postgresElf, "QUIET_AUDIT_RELOAD_NOT_POSTGRES");
      await this.#docker(
        ["kill", "--signal", "SIGHUP", target.containerId],
        deadline,
        target.daemonId,
      );
      const after = await this.#assertTarget(target, deadline);
      assert.equal(after.State.Running, true, "QUIET_AUDIT_RELOAD_EXITED");
      assert.equal(after.State.Pid, before.State.Pid, "QUIET_AUDIT_RELOAD_PID_CHANGED");
      assert.equal(after.State.StartedAt, before.State.StartedAt, "QUIET_AUDIT_RELOAD_RESTARTED");
      await this.#custody.record("postgres-reload-signal", {
        profile: target.profile,
        containerId: target.containerId,
      });
    });
  }

  async fenceHelper(target: QuietAuditTarget, helper: QuietAuditHelper): Promise<void> {
    await this.#stage(
      "fence_helper",
      async (deadline) => {
        const completed = this.#fenced.get(helper.containerId);
        if (completed) {
          await this.#assertTarget(target, deadline);
          assert.deepEqual(helper, completed.helper, "QUIET_AUDIT_FENCED_HELPER_BINDING");
          assert.equal(helper.runId, this.#custody.runId, "QUIET_AUDIT_FENCED_HELPER_RUN");
          assert.equal(
            helper.targetContainerId,
            target.containerId,
            "QUIET_AUDIT_FENCED_HELPER_TARGET",
          );
          return;
        }
        this.#fencing.add(helper.containerId);
        const before = await this.#assertHelper(target, helper, deadline);
        this.#uncertain.add(helper.containerId);
        if (before.State.Running) {
          await this.#docker(
            ["kill", "--signal", "SIGKILL", helper.containerId],
            deadline,
            target.daemonId,
          );
        }
        let after = await this.#assertHelper(target, helper, deadline);
        for (
          let count = 0;
          count < quietAuditLimits.maximumObservations &&
          (after.State.Running || after.State.Pid !== 0);
          count++
        ) {
          this.#observation();
          await this.#custody.check();
          await new Promise<void>((resolve) =>
            setTimeout(resolve, Math.min(100, remaining(deadline))),
          );
          after = await this.#assertHelper(target, helper, deadline);
        }
        assert.equal(after.State.Running, false, "QUIET_AUDIT_HELPER_RUNNING_RETAINED");
        assert.equal(after.State.Pid, 0, "QUIET_AUDIT_HELPER_PID_RETAINED");
        if (before.State.Running || before.State.Pid > 0) {
          assert.ok(
            Number.isFinite(Date.parse(after.State.FinishedAt)) &&
              Date.parse(after.State.FinishedAt) >= Date.parse(before.State.StartedAt),
            "QUIET_AUDIT_HELPER_EXIT_UNCONFIRMED",
          );
        }
        const original = this.#pending.get(helper.containerId);
        if (original) {
          await Promise.allSettled([original]);
        }
        await this.#custody.record("helper-exit-confirmed", { helper, state: publicState(after) });
        await this.#custody.record("helper-fenced", { helper });
        // The durable exit receipt survives removal or an uncertain removal acknowledgment.
        this.#helpers.delete(helper.containerId);
        this.#fenced.set(
          helper.containerId,
          Object.freeze({ helper: Object.freeze({ ...helper }), state: publicState(after) }),
        );
        await this.#docker(["rm", helper.containerId], deadline, target.daemonId);
        const remainingIds = (
          await this.#docker(
            [
              "ps",
              "--all",
              "--no-trunc",
              "--filter",
              `id=${helper.containerId}`,
              "--format",
              "{{.ID}}",
            ],
            deadline,
            target.daemonId,
          )
        )
          .toString("utf8")
          .trim();
        assert.equal(remainingIds, "", "QUIET_AUDIT_HELPER_REMOVAL_UNCONFIRMED");
      },
      quietAuditLimits.stopMs,
    );
  }
}

export function createQuietAuditDocker(custody: QuietAuditCustody): QuietAuditDocker {
  return new Rc7QuietAuditDocker(custody);
}
