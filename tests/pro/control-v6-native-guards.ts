import { executeQualificationFile as execute } from "../../scripts/qualification/docker-host.mjs";
import { activeQualification } from "./active-qualification.ts";
import assert from "node:assert/strict";
import {
  assertQuietAuditCapability,
  isOwnedQuietAuditWatchdog,
  quietAuditWatchdogScript,
} from "./quiet-audit-state.ts";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { createRequire } from "node:module";
import { lstat, mkdir, open, readFile, readdir, realpath, unlink } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import type { Client } from "pg";
import { z } from "zod";
import type { RuntimeBinding } from "../../src/execution/application/distributed-ports.ts";
import type { DockerRuntimeFencer } from "../../src/execution/infrastructure/coordination/docker-fencer.ts";
import { PublicRuntimeReceiptVerifier } from "../../src/execution/infrastructure/coordination/runtime-receipt.ts";
import { profileTarget, type ProfileManifest, type ProfileName } from "./profiles.mjs";
import { referenceNodeImage } from "./artifact-fixture.ts";
import { fingerprintOwnedRows } from "./control-v6-row-fingerprint.mjs";
import { observeNativeReadSet } from "./native-read-set.ts";
import { assertNativeFileGuard } from "./native-file-guard.ts";

const nativeSuiteSchema = z.enum(["control-v6-native", "control-lookup-settlement"]);
const nativeSuiteScripts = Object.freeze({
  "control-v6-native": "tests/pro/control-v6-native.test.ts",
  "control-lookup-settlement": "tests/pro/control-lookup-settlement.test.ts",
});
type NativeSuite = z.infer<typeof nativeSuiteSchema>;
const require = createRequire(import.meta.url);
const hash = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
export const controlV6AncestorGuardSchema = z.strictObject({
  pid: z.number().int().positive(),
  runId: z.uuid(),
  target: z.string(),
  qualificationSet: z.literal(activeQualification.qualificationSet).optional(),
});
const sourceFreezeSchema = z.strictObject({ files: z.record(z.string(), digest), sha256: digest });
export type ControlV6SourceFreeze = Readonly<Omit<z.infer<typeof sourceFreezeSchema>, "files">> & {
  readonly files: Readonly<Record<string, string>>;
};
export type ControlV6NativeTarget = "control-pg17" | "pg18-control-only";
const runtimeBindingSchema = z.strictObject({
  generation: z.uuid(),
  runtimeId: z.string().min(1).max(128),
  containerId: digest,
  artifactHash: digest,
});
const runtimeReceiptSchema = runtimeBindingSchema.extend({
  action: z.literal("fenced"),
  proof: z.string().min(1).max(4096),
});
const completedSchema = z.strictObject({
  version: z.literal(1),
  qualificationSet: z.literal(activeQualification.qualificationSet),
  target: z.enum(["control-pg17", "pg18-control-only"]),
  runId: z.uuid(),
  sourceSha256: digest,
  binding: runtimeBindingSchema,
  publicKey: z.string().min(64).max(2048),
  receipt: runtimeReceiptSchema,
});
type Completed = z.infer<typeof completedSchema>;
export interface KnownControlV6Runtime {
  readonly binding: Readonly<RuntimeBinding>;
  readonly publicKey: string;
  readonly evidence:
    "reviewed_original_positive_retirement" | "verified_maintained_completed_receipt";
}

export const controlV6NativeDirectory = resolve(
  profileTarget("control").directory,
  "../..",
  "control-v6-native",
);

function producer(value: unknown): value is () => Promise<unknown> {
  return typeof value === "function";
}
export async function captureControlV6SourceFreeze(): Promise<ControlV6SourceFreeze> {
  const module: unknown = require("../../scripts/qualification/plan.mjs");
  assert.ok(typeof module === "object" && module !== null);
  const method: unknown = Reflect.get(module, "sourceManifest");
  assert.ok(producer(method));
  const value = sourceFreezeSchema.parse(await method());
  return Object.freeze({ files: Object.freeze({ ...value.files }), sha256: value.sha256 });
}
export async function checkControlV6SourceFreeze(expected: ControlV6SourceFreeze): Promise<void> {
  const actual = await captureControlV6SourceFreeze();
  assert.equal(actual.sha256, expected.sha256, "CONTROL_V6_NATIVE_SOURCE_DRIFT");
  assert.deepEqual(actual.files, expected.files);
}
function uid() {
  const value = process.getuid?.();
  assert.ok(value !== undefined, "CONTROL_V6_NATIVE_UNIX_REQUIRED");
  return value;
}
async function syncRuntimeGuardDirectory() {
  const file = await open(".runtime", "r");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}
async function boundedFile(path: string, maximum = 2 * 1024 * 1024) {
  assert.equal(await realpath(path), resolve(path), "CONTROL_V6_NATIVE_FILE_SYMLINK");
  const before = await lstat(path);
  assert.ok(before.isFile() && before.nlink === 1 && before.size <= maximum);
  assert.equal(before.uid, uid());
  const bytes = await readFile(path);
  const after = await lstat(path);
  // The change time is not compared: on the reference host it moves without any write by this project.
  for (const field of ["dev", "ino", "size", "mtimeMs", "mode", "nlink"] as const) {
    assert.equal(after[field], before[field]);
  }
  assert.equal(bytes.byteLength, before.size);
  return bytes;
}
async function command(name: "docker" | "ps", args: readonly string[]) {
  return (
    await execute(name, [...args], { encoding: "utf8", timeout: 15000, maxBuffer: 1024 * 1024 })
  ).stdout.trim();
}
async function localDockerEndpoint() {
  const context: unknown = JSON.parse(
    await command("docker", ["context", "inspect", "--format", "{{json .Endpoints.docker}}"]),
  );
  const endpoint = z.object({ Host: z.string().min(1).max(512) }).parse(context).Host;
  const hasControlCharacter = Array.from(endpoint).some(
    (character) => character.charCodeAt(0) < 32,
  );
  assert.equal(hasControlCharacter, false, "CONTROL_V6_NATIVE_DOCKER_ENDPOINT_NOT_LOCAL");
  assert.match(endpoint, /^unix:\/\/\/[^\s]+$/u, "CONTROL_V6_NATIVE_DOCKER_ENDPOINT_NOT_LOCAL");

  return endpoint;
}
async function localDockerRuntimeId(endpoint: string) {
  return z
    .string()
    .min(1)
    .max(128)
    .parse(await command("docker", ["--host", endpoint, "info", "--format", "{{.ID}}"]));
}
async function localDockerIdentity(verifiedEndpoint?: string) {
  if (verifiedEndpoint === undefined) {
    const endpoint = await localDockerEndpoint();
    const runtimeId = await localDockerRuntimeId(endpoint);

    return { endpoint, runtimeId };
  }

  const [endpoint, runtimeId] = await observeNativeReadSet([
    localDockerEndpoint(),
    localDockerRuntimeId(verifiedEndpoint),
  ]);

  return { endpoint, runtimeId };
}
export async function prepareControlV6PrivateDirectory(path: string) {
  const child = relative(controlV6NativeDirectory, resolve(path));
  assert.ok(child === "" || (!child.startsWith("..") && !child.startsWith("/")));
  await mkdir(path, { recursive: true, mode: 0o700 });
  assert.equal(await realpath(path), resolve(path), "CONTROL_V6_NATIVE_DIRECTORY_SYMLINK");
  const info = await lstat(path);
  assert.ok(info.isDirectory() && !info.isSymbolicLink());
  assert.equal(info.uid, uid());
}
async function processInventory() {
  const entries: { pid: number; parent: number; command: string }[] = [];
  for (const line of (await command("ps", ["-axo", "pid=,ppid=,command="])).split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/u.exec(line);
    if (match?.[1] && match[2] && match[3]) {
      entries.push({ pid: Number(match[1]), parent: Number(match[2]), command: match[3] });
    }
  }
  return entries;
}
async function ancestors() {
  const entries = await processInventory();
  const ids = new Set<number>();
  let next = process.ppid;
  for (let depth = 0; depth < 16 && next > 1; depth++) {
    const entry = entries.find((row) => row.pid === next);
    assert.ok(entry, "CONTROL_V6_NATIVE_PARENT_CHAIN_UNCONFIRMED");
    assert.equal(ids.has(next), false);
    ids.add(next);
    next = entry.parent;
  }
  return { ids, entries };
}

function processScriptArguments(commandLine: string, script: string) {
  const argumentsList = commandLine.trim().split(/\s+/u);
  assert.ok(argumentsList.length <= 32);
  const index = argumentsList.findIndex((value) => value === script || value === resolve(script));
  assert.ok(index >= 1, "CONTROL_V6_NATIVE_OWNER_SCRIPT_ARGUMENT");
  return argumentsList.slice(index + 1);
}

/** Reject competing runs before computing source hashes or making Docker observations. */
export async function assertControlV6NativeRunner(suite: NativeSuite = "control-v6-native") {
  const selectedSuite = nativeSuiteSchema.parse(suite);
  const body = z
    .strictObject({
      pid: z.number().int().positive(),
      runId: z.uuid(),
      target: z.literal(`pro-${selectedSuite}`),
    })
    .parse(JSON.parse((await boundedFile(".runtime/resilience.lock", 4096)).toString("utf8")));
  const chain = await ancestors();
  assert.ok(chain.ids.has(body.pid), "CONTROL_V6_NATIVE_MUST_RUN_THROUGH_OWNED_SUITE");
  const owner = chain.entries.find((entry) => entry.pid === body.pid);
  assert.ok(owner);
  assert.deepEqual(processScriptArguments(owner.command, "tests/pro/run.mjs"), [selectedSuite]);
}

/** Adopt only a genuine ancestor runner's exact guard; the fixture always owns a separate operator guard. */
export async function acquireControlV6NativeGuards(
  runId: string,
  suite: NativeSuite = "control-v6-native",
) {
  const selectedSuite = nativeSuiteSchema.parse(suite);
  assert.equal(process.env.PQE_PRO_QUALIFICATION_SET, activeQualification.qualificationSet);
  for (const key of [
    "DATABASE_URL",
    "PGHOST",
    "PGPORT",
    "PGDATABASE",
    "PGUSER",
    "PGPASSWORD",
    "PGSERVICE",
    "PGOPTIONS",
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "PQE_SOURCE_CONFIG",
    "PQE_CONTROL_CONFIG",
  ]) {
    assert.equal(process.env[key], undefined, "CONTROL_V6_NATIVE_AMBIENT_OVERRIDE");
  }
  const chain = await ancestors();
  let docker: Awaited<ReturnType<typeof localDockerIdentity>>;
  const body =
    JSON.stringify({
      pid: process.pid,
      runId,
      target: "control-v6-native-operator",
      qualificationSet: activeQualification.qualificationSet,
    }) + "\n";
  const lockPaths = [
    ".runtime/qualification.lock",
    ".runtime/resilience.lock",
    ".runtime/control-v6-native.operator.lock",
  ];
  const guards: {
    path: string;
    owned: boolean;
    body: string;
    device: number;
    inode: number;
    mode: number;
    file?: Awaited<ReturnType<typeof open>>;
    initialized: boolean;
    closed: boolean;
    released: boolean;
  }[] = [];
  await mkdir(".runtime", { recursive: true });
  function verify(guard: (typeof guards)[number]): Promise<void> {
    // Preserve the owned asynchronous rejection port for concurrent custody checks.
    return Promise.resolve().then(() => {
      assert.equal(guard.released, false);
      assertNativeFileGuard({
        path: guard.path,
        body: guard.body,
        device: guard.device,
        inode: guard.inode,
        mode: guard.mode,
        uid: uid(),
      });
    });
  }
  try {
    for (const path of lockPaths) {
      let file: Awaited<ReturnType<typeof open>> | undefined;
      let owned = true;
      let expectedBody = body;
      try {
        file = await open(path, "wx", 0o600);
      } catch (error) {
        const code: unknown = error instanceof Error ? Reflect.get(error, "code") : undefined;
        if (code !== "EEXIST" || path.endsWith(".operator.lock")) {
          throw error;
        }
        owned = false;
        expectedBody = (await boundedFile(path, 4096)).toString("utf8");
        const existing = controlV6AncestorGuardSchema.parse(JSON.parse(expectedBody));
        assert.ok(chain.ids.has(existing.pid), "CONTROL_V6_NATIVE_GUARD_NOT_ANCESTOR");
        const owner = chain.entries.find((entry) => entry.pid === existing.pid);
        assert.ok(owner);
        if (path.endsWith("resilience.lock")) {
          assert.equal(existing.target, `pro-${selectedSuite}`);
          assert.deepEqual(processScriptArguments(owner.command, "tests/pro/run.mjs"), [
            selectedSuite,
          ]);
          const evidence = process.env.PQE_EVIDENCE_DIR;
          assert.ok(evidence);
          const evidencePath = resolve(evidence);
          assert.match(relative(resolve("docs/evidence/pro"), evidencePath), /^[^./][^/]*$/u);
          const manifest: unknown = JSON.parse(
            (await boundedFile(join(evidencePath, "manifest.json"))).toString("utf8"),
          );
          const runner = z
            .object({
              runId: z.literal(existing.runId),
              suite: z.literal(selectedSuite),
              sourceHashesFrozenBeforeRun: z.record(z.string(), digest),
              command: z.array(z.string()).max(32),
            })
            .parse(manifest);
          assert.ok(runner.command.includes(nativeSuiteScripts[selectedSuite]));
          for (const [source, expected] of Object.entries(runner.sourceHashesFrozenBeforeRun)) {
            assert.equal(
              source.split("/").some((part) => part === "." || part === ".." || part === ""),
              false,
            );
            assert.match(
              source,
              /^(?:src\/|dist\/|tests\/(?:pro|consumers)\/|scripts\/|package(?:-lock)?\.json$|tsconfig.*\.json$|eslint\.config\.mjs$)/u,
            );
            assert.equal(hash(await boundedFile(source, 4 * 1024 * 1024)), expected);
          }
        } else {
          assert.ok(["verification-component", "verification-release"].includes(existing.target));
          processScriptArguments(owner.command, "scripts/verify-pro.mjs");
        }
      }
      const info = await lstat(path);
      const guard = {
        path,
        owned,
        body: expectedBody,
        device: info.dev,
        inode: info.ino,
        mode: info.mode & 0o777,
        ...(file ? { file } : {}),
        initialized: !owned,
        closed: false,
        released: false,
      };
      guards.push(guard);
      if (file) {
        await file.writeFile(body);
        await file.sync();
        guard.initialized = true;
      }
      await verify(guard);
    }
    await syncRuntimeGuardDirectory();
    docker = await localDockerIdentity();
  } catch (error) {
    const cleanupFailures: unknown[] = [];
    for (const guard of [...guards].reverse()) {
      if (guard.owned) {
        try {
          if (guard.initialized) {
            await verify(guard);
          }
          await guard.file?.close();
          guard.closed = true;
          if (guard.initialized) {
            await verify(guard);
            await unlink(guard.path);
            guard.released = true;
          }
        } catch (failure) {
          cleanupFailures.push(failure);
          if (!guard.closed) {
            try {
              await guard.file?.close();
              guard.closed = true;
            } catch (closeFailure) {
              cleanupFailures.push(closeFailure);
            }
          }
        }
      }
    }
    if (cleanupFailures.length > 0) {
      throw new AggregateError(
        cleanupFailures,
        "CONTROL_V6_NATIVE_PREACTOR_GUARD_CLEANUP_UNCERTAIN",
        { cause: error },
      );
    }
    throw error;
  }
  async function checkCustody() {
    await observeNativeReadSet([
      ...guards.map((guard) => verify(guard)),
      assertQuietAuditCapability(new Set([process.pid, ...chain.ids])),
    ]);
  }
  async function checkRuntime() {
    assert.deepEqual(
      await localDockerIdentity(docker.endpoint),
      docker,
      "CONTROL_V6_NATIVE_DOCKER_IDENTITY_CHANGED",
    );
  }
  async function checkAncestors() {
    const current = await ancestors();
    for (const guard of guards.filter((value) => !value.owned)) {
      const existing = z.object({ pid: z.number() }).parse(JSON.parse(guard.body));
      assert.ok(current.ids.has(existing.pid));
    }
  }
  async function check() {
    await observeNativeReadSet([checkRuntime(), checkCustody(), checkAncestors()]);
  }
  return {
    ancestorPids: chain.ids,
    runtimeId: docker.runtimeId,
    check,
    checkCustody,
    async closeHandles() {
      for (const guard of guards) {
        if (guard.owned && !guard.closed) {
          await guard.file?.close();
          guard.closed = true;
        }
      }
    },
    async release() {
      await check();
      for (const guard of [...guards].reverse()) {
        if (guard.owned) {
          await verify(guard);
          await guard.file?.close();
          guard.closed = true;
          await verify(guard);
          await unlink(guard.path);
          guard.released = true;
        }
      }
      await syncRuntimeGuardDirectory();
    },
    description() {
      return guards.map(({ path, owned, released }) => ({
        path,
        ownership: owned ? "fixture" : "attested_ancestor_runner",
        releasedByFixture: released,
      }));
    },
  };
}
export async function assertControlV6NoPeers(ancestorPids: ReadonlySet<number>) {
  for (const entry of await processInventory()) {
    if (entry.pid === process.pid || ancestorPids.has(entry.pid)) {
      continue;
    }
    if (
      entry.command.includes(quietAuditWatchdogScript) &&
      (await isOwnedQuietAuditWatchdog(entry, new Set([process.pid, ...ancestorPids])))
    ) {
      continue;
    }
    assert.equal(
      /(?:scripts\/verify-pro|tests\/pro\/|scripts\/(?:dev|postgres)\.mjs|tests\/(?:resilience|fleet|soak|coordinator-recovery)|playwright(?:\/cli)?|\.runtime\/.*(?:diagnostic|handoff|bootstrap-proposal))/u.test(
        entry.command,
      ),
      false,
      "CONTROL_V6_NATIVE_PEER_PRESENT",
    );
  }
  assert.equal(
    await command("docker", [
      "ps",
      "--filter",
      "label=org.pqe.project=progressive-query-engine",
      "--filter",
      "label=org.pqe.role=pro-worker",
      "--format",
      "{{.ID}}",
    ]),
    "",
  );
}
export async function assertControlV6Storage(name: ProfileName, manifest: ProfileManifest) {
  const target = profileTarget(name);
  const inspected: unknown = JSON.parse(await command("docker", ["inspect", manifest.containerId]));
  const container = z
    .array(
      z.object({
        Mounts: z.array(
          z.object({
            Type: z.string(),
            Name: z.string(),
            Destination: z.string(),
            RW: z.boolean(),
          }),
        ),
        Config: z.object({ Env: z.array(z.string()) }),
      }),
    )
    .length(1)
    .parse(inspected)[0];
  assert.ok(container);
  const prefix = `pqe-pro-${name}-${manifest.id}`;
  assert.deepEqual(
    container.Mounts.sort((left, right) => left.Name.localeCompare(right.Name)),
    [
      { Type: "volume", Name: `${prefix}-data`, Destination: target.dataMountPath, RW: true },
      { Type: "volume", Name: `${prefix}-tls`, Destination: "/pqe-tls", RW: false },
    ].sort((left, right) => left.Name.localeCompare(right.Name)),
  );
  assert.deepEqual(
    container.Config.Env.filter((value) => value.startsWith("PGDATA=")),
    [`PGDATA=${target.dataDirectory}`],
  );
}

export const controlV6NativeArtifactHash =
  "bd2b85bd6887e89031e5429846d589f7f70c018f5cda4f9f521007c20ad82bc2";

/** Preserve only the byte-exact qualified rc5 lookup receipt; new producers use the canonical recipe. */
export function isSupportedControlV6NativeRecipe(input: {
  readonly target: ControlV6NativeTarget;
  readonly artifactHash: string;
  readonly receiptSha256: string;
}): boolean {
  if (input.artifactHash === controlV6NativeArtifactHash) {
    return true;
  }

  return (
    input.target === "control-pg17" &&
    input.artifactHash === "49cb61217d9e768d5602aee4f3ecf5111a86a6d9998bee6176b3d96728b25048" &&
    input.receiptSha256 === "6f7304c47d27cf68fa8ab2b5a658358c603ef52d64a73d33039d75a52c511cd4"
  );
}

const completedDirectory = (target: ControlV6NativeTarget) =>
  join(controlV6NativeDirectory, "completed", target);
export async function loadControlV6RetiredState(
  target: ControlV6NativeTarget,
): Promise<readonly KnownControlV6Runtime[]> {
  const values: KnownControlV6Runtime[] = [];
  let names: string[];
  try {
    names = await readdir(completedDirectory(target));
  } catch (error) {
    const code: unknown = error instanceof Error ? Reflect.get(error, "code") : undefined;
    if (code === "ENOENT") {
      return values;
    }
    throw error;
  }
  assert.ok(names.length <= 256, "CONTROL_V6_NATIVE_RETAINED_RUN_LIMIT");
  for (const name of names.sort()) {
    assert.match(name, /^[a-f0-9-]{36}\.json$/u);
    assert.equal((await lstat(join(completedDirectory(target), name))).mode & 0o777, 0o600);
    const metadata = await boundedFile(join(completedDirectory(target), name), 16384);
    const value = completedSchema.parse(JSON.parse(metadata.toString("utf8")));
    assert.equal(value.target, target);
    assert.equal(name, `${value.runId}.json`);
    assert.equal(value.binding.generation, value.receipt.generation);
    assert.equal(
      isSupportedControlV6NativeRecipe({
        target,
        artifactHash: value.binding.artifactHash,
        receiptSha256: hash(metadata),
      }),
      true,
      "CONTROL_V6_NATIVE_RETAINED_RECIPE_UNQUALIFIED",
    );
    const verifier = new PublicRuntimeReceiptVerifier(
      value.publicKey,
      new Map([[value.binding.artifactHash, referenceNodeImage]]),
    );
    assert.equal(await verifier.verify(value.receipt), true);
    for (const key of ["generation", "runtimeId", "containerId", "artifactHash"] as const) {
      assert.equal(value.receipt[key], value.binding[key]);
    }
    assert.equal(
      values.some((entry) => entry.binding.generation === value.binding.generation),
      false,
    );
    values.push({
      binding: value.binding,
      publicKey: value.publicKey,
      evidence: "verified_maintained_completed_receipt",
    });
  }
  return values;
}

/** Only the current profile's private owner key can attest another maintained fixture. */
export async function sharedControlV6OwnerPublicKey(): Promise<string | undefined> {
  const path = join(profileTarget("control").directory, "fencer-key");
  let key: Buffer;

  try {
    key = await boundedFile(path, 32);
  } catch (error) {
    const code: unknown = error instanceof Error ? Reflect.get(error, "code") : undefined;
    if (code === "ENOENT") {
      return undefined;
    }
    throw error;
  }

  assert.equal(key.length, 32, "CONTROL_V6_HISTORY_OWNER_KEY_LENGTH");
  assert.equal((await lstat(path)).mode & 0o777, 0o600, "CONTROL_V6_HISTORY_OWNER_KEY_MODE");
  const signingKey = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), key]),
    format: "der",
    type: "pkcs8",
  });

  return createPublicKey(signingKey).export({ type: "spki", format: "pem" }).toString();
}

export async function validatePg18RetiredState(
  value: Client,
  known: readonly KnownControlV6Runtime[],
  currentGeneration?: string,
  sourceServerId = activeQualification.ids.pg18,
) {
  const rows = z
    .array(
      z.object({
        id: z.uuid(),
        runtime_id: z.string(),
        container_id: digest,
        artifact_hash: digest,
        state: z.literal("retired"),
        boot_id: z.uuid(),
        fencing_evidence: runtimeReceiptSchema,
      }),
    )
    .max(256)
    .parse(
      (
        await value.query<Record<string, unknown>>({
          text: "SELECT id::text,runtime_id,container_id,artifact_hash,state,boot_id::text,fencing_evidence FROM pqe_control.generations WHERE ($1::uuid IS NULL OR id<>$1) ORDER BY id LIMIT 257",
          values: [currentGeneration ?? null],
        })
      ).rows,
    );
  const required = known.filter(
    (entry) => entry.evidence === "verified_maintained_completed_receipt",
  );
  for (const entry of required) {
    assert.ok(
      rows.some((row) => row.id === entry.binding.generation),
      "CONTROL_V6_RETIRED_RECORDED_GENERATION_MISSING",
    );
  }
  assert.ok(
    rows.length >= required.length && rows.length <= known.length,
    "CONTROL_V6_UNRECOGNIZED_RETIRED_STATE",
  );
  for (const row of rows) {
    const expected = known.find((entry) => entry.binding.generation === row.id);
    assert.ok(expected, "CONTROL_V6_PG18_RETIRED_GENERATION_NOT_OWNED");
    assert.deepEqual(
      {
        generation: row.id,
        runtimeId: row.runtime_id,
        containerId: row.container_id,
        artifactHash: row.artifact_hash,
      },
      expected.binding,
    );
    for (const key of ["generation", "runtimeId", "containerId", "artifactHash"] as const) {
      assert.equal(row.fencing_evidence[key], expected.binding[key]);
    }
    assert.deepEqual(
      (
        await value.query<Record<string, unknown>>({
          text: "SELECT server_id::text,units FROM pqe_control.allocations WHERE generation=$1",
          values: [row.id],
        })
      ).rows,
      [{ server_id: sourceServerId, units: 13 }],
    );
    assert.deepEqual(
      (
        await value.query<Record<string, unknown>>({
          text: "SELECT count(*) FILTER(WHERE phase<>'settled')::integer AS unsettled,count(*) FILTER(WHERE source_id NOT LIKE 'v6.native.%' AND source_id NOT LIKE 'v7.native.%')::integer AS foreign_source,coalesce(sum(unknown_remote_outcomes),0)::integer AS unknown FROM pqe_control.operations WHERE generation=$1",
          values: [row.id],
        })
      ).rows,
      [{ unsettled: 0, foreign_source: 0, unknown: 0 }],
    );
  }
  if (rows.length > 0) {
    assert.deepEqual(
      (
        await value.query<Record<string, unknown>>(
          "SELECT server_id::text,max_units,operations_reserve,controller_units,generation_units FROM pqe_control.budgets ORDER BY server_id",
        )
      ).rows,
      [
        {
          server_id: sourceServerId,
          max_units: 64,
          operations_reserve: 8,
          controller_units: 3,
          generation_units: 13,
        },
      ],
    );
  }
}
export async function saveControlV6RetiredState(
  target: ControlV6NativeTarget,
  binding: RuntimeBinding,
  fencer: DockerRuntimeFencer,
  runId: string,
  source: ControlV6SourceFreeze,
) {
  const runtime = runtimeBindingSchema.parse({
    generation: binding.generation,
    runtimeId: binding.runtimeId,
    containerId: binding.containerId,
    artifactHash: binding.artifactHash,
  });
  const receipt = await fencer.fence(runtime);
  assert.equal(await fencer.verify(receipt), true);
  const value: Completed = completedSchema.parse({
    version: 1,
    qualificationSet: activeQualification.qualificationSet,
    target,
    runId,
    sourceSha256: source.sha256,
    binding: runtime,
    publicKey: fencer.publicKey(),
    receipt,
  });
  await prepareControlV6PrivateDirectory(completedDirectory(target));
  const file = await open(join(completedDirectory(target), `${runId}.json`), "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(value) + "\n");
    await file.sync();
  } finally {
    await file.close();
  }
  const parent = await open(completedDirectory(target), "r");
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}

export const controlV6LedgerRelations = [
  "generations",
  "operation_function_installations",
  "allocations",
  "operations",
  "resources",
  "outcomes",
] as const;
export type ControlV6LedgerRelation = (typeof controlV6LedgerRelations)[number];

export async function controlV6RelationFingerprint(
  client: Client,
  relation: ControlV6LedgerRelation,
  generation?: string,
  ownUnscopedCommands: readonly string[] = [],
  onReadBoundary?: () => Promise<void>,
  transactionScope: "helper" | "quiescent" = "helper",
) {
  assert.ok(controlV6LedgerRelations.includes(relation), "CONTROL_V6_UNKNOWN_LEDGER_RELATION");
  const fingerprint = await fingerprintOwnedRows(
    client,
    `pqe_control.${relation}`,
    {
      ...(generation === undefined ? {} : { excludeGeneration: generation }),
      ...(relation === "outcomes" ? { excludeCommands: ownUnscopedCommands } : {}),
    },
    onReadBoundary,
    transactionScope,
  );
  const row = z
    .strictObject({
      count: z.number().int().nonnegative().max(20000000),
      digest,
      rowOrder: z.literal("heap_tuple_binary_xmin_v3"),
    })
    .parse({
      count: Number(fingerprint.rows),
      digest: fingerprint.digest,
      rowOrder: fingerprint.rowOrder,
    });

  return { relation, ...row };
}

/** Validate the complete relation set before restoring its canonical publication order. */
export function assembleControlV6LedgerFingerprint(values: unknown) {
  const rows = z
    .array(
      z.strictObject({
        relation: z.enum(controlV6LedgerRelations),
        count: z.number().int().nonnegative().max(20000000),
        digest,
        rowOrder: z.literal("heap_tuple_binary_xmin_v3"),
      }),
    )
    .length(controlV6LedgerRelations.length)
    .parse(values);
  assert.equal(
    new Set(rows.map((row) => row.relation)).size,
    rows.length,
    "CONTROL_V6_DUPLICATE_LEDGER_RELATION",
  );

  return controlV6LedgerRelations.map((relation) => {
    const row = rows.find((candidate) => candidate.relation === relation);
    assert.ok(row, "CONTROL_V6_MISSING_LEDGER_RELATION");
    return row;
  });
}

/** Hash every pre-existing ledger row and xmin; only this run's explicit generation/command IDs are excluded. */
export async function controlV6RetiredLedgerFingerprint(
  client: Client,
  generation?: string,
  ownUnscopedCommands: readonly string[] = [],
  onReadBoundary?: () => Promise<void>,
  transactionScope: "helper" | "quiescent" = "helper",
) {
  const result = [];

  for (const relation of controlV6LedgerRelations) {
    result.push(
      await controlV6RelationFingerprint(
        client,
        relation,
        generation,
        ownUnscopedCommands,
        onReadBoundary,
        transactionScope,
      ),
    );
  }

  return result;
}

/** Empty means every operational ledger relation, never merely zero active generations. */
export async function assertControlV6EmptyLedger(client: Client) {
  const counts = await client.query<Record<string, unknown>>(`SELECT
    (SELECT count(*)::integer FROM pqe_control.budgets) AS budgets,
    (SELECT count(*)::integer FROM pqe_control.generations) AS generations,
    (SELECT count(*)::integer FROM pqe_control.allocations) AS allocations,
    (SELECT count(*)::integer FROM pqe_control.operations) AS operations,
    (SELECT count(*)::integer FROM pqe_control.outcomes) AS outcomes,
    (SELECT count(*)::integer FROM pqe_control.resources) AS resources`);
  assert.deepEqual(
    counts.rows,
    [{ budgets: 0, generations: 0, allocations: 0, operations: 0, outcomes: 0, resources: 0 }],
    "CONTROL_V6_NATIVE_FRESH_FIXTURE_NOT_EMPTY",
  );
}
