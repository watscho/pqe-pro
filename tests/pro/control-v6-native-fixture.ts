import {
  executeQualificationFile as execute,
  qualificationFencerTarget,
} from "../../scripts/qualification/docker-host.mjs";
import { activeQualification } from "./active-qualification.ts";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { TLSSocket } from "node:tls";
import { performance } from "node:perf_hooks";
import { Client, type ClientConfig } from "pg";
import { z } from "zod";
import { connectionConfig, guardProfile, profileTarget } from "./profiles.mjs";
import { sourceConfig } from "./config.ts";
import { referenceNodeImage } from "./artifact-fixture.ts";
import { runControlOutcomeLookupNative } from "./control-outcome-lookup-native.ts";
import { runAuthorityLeaseLockNative } from "./authority-lease-lock-native.ts";
import { runRegisteredSessionNative } from "./registered-session-native.ts";
import { runFunctionAttestationNative } from "./function-attestation-native.ts";
import { fingerprintQuiescenceGuard } from "./control-v6-bootstrap-state.mjs";
import { withNativeInventoryClient } from "./native-inventory-client.ts";
import { auditRetainedControlLedger } from "./native-control-history-audit.ts";
import { checkNativeReadBoundary } from "./native-read-boundary.ts";
import { observeNativeReadSet } from "./native-read-set.ts";
import { controlV6FixtureConfig } from "./control-v6-bootstrap-config.ts";
import { validateSharedControlV6History } from "./control-v6-shared-history.ts";
import { latestProductionWorkerArtifact } from "./runtime-artifacts.ts";
import type {
  AuthorityToken,
  RuntimeReceipt,
} from "../../src/execution/application/distributed-ports.ts";
import { verifyControlV6FingerprintEncoding } from "./control-v6-fingerprint-native.ts";
import { NativeRenewalClock, nativeControlFailureSnapshot } from "./control-v6-native-renewal.ts";
import { CoordinationService } from "../../src/execution/application/coordination-service.ts";
import { DockerRuntimeFencer } from "../../src/execution/infrastructure/coordination/docker-fencer.ts";
import { FileFencingJournal } from "../../src/execution/infrastructure/coordination/fencing-journal.ts";
import { PostgresCoordinationStore } from "../../src/execution/infrastructure/coordination/postgres-store.ts";
import { PostgresSettlementProbe } from "../../src/execution/infrastructure/coordination/postgres-settlement.ts";
import { BoundedPostgresClient } from "../../src/execution/infrastructure/postgres/bounded-client.ts";
import {
  legacyInstallerAttestationSql,
  runControlV6NativeScenarios,
  type GuardedControlV6NativeFixture,
  type OwnedMetadataBackend,
} from "./control-v6-native-scenarios.ts";
import {
  runBudgetAfterWaitProof,
  runTerminalAuthorityLeaseProof,
} from "./control-v6-native-barriers.ts";
import {
  runScopedControlV7Native,
  runScopedControlV7Retirement,
  runScopedControlV7Terminal,
} from "./control-v6-native-v7-barriers.ts";
import {
  acquireControlV6NativeGuards,
  checkControlV6SourceFreeze,
  assertControlV6Storage,
  assertControlV6NoPeers,
  validatePg18RetiredState,
  saveControlV6RetiredState,
  controlV6RetiredLedgerFingerprint,
  assertControlV6EmptyLedger,
  prepareControlV6PrivateDirectory,
  loadControlV6RetiredState,
  sharedControlV6OwnerPublicKey,
  controlV6NativeDirectory,
  controlV6NativeArtifactHash,
  type ControlV6SourceFreeze,
  type ControlV6NativeTarget,
} from "./control-v6-native-guards.ts";

const directory = controlV6NativeDirectory;
const failedClients = new WeakSet<Client>();
const profiles = {
  pg17: {
    id: activeQualification.ids.pg17,
    port: activeQualification.ports.pg17,
    database: "pqe_pro_source",
    version: 170011,
  },
  pg18: {
    id: activeQualification.ids.pg18,
    port: activeQualification.ports.pg18,
    database: "pqe_pro_source",
    version: 180006,
  },
  control: {
    id: activeQualification.ids.control,
    port: activeQualification.ports.control,
    database: "pqe_pro_control",
    version: 170011,
  },
} as const;
type Target = ControlV6NativeTarget;
type Identity = OwnedMetadataBackend["identity"];
type FinalAuditPhase =
  "guard_custody" | "inventory" | "peer_absence" | "source_freeze" | "final_lock_check";

const hash = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");

const idleRecipe = Object.freeze({
  version: 1,
  scope: "metadata-only idle runtime fencing conformance; not an application release image",
  image: "sha256:2c87ef9bd3c6a3bd4b472b4bec2ce9d16354b0c574f736c476489d09f560a203",
  pull: "never",
  isolation: Object.freeze([
    "--restart",
    "no",
    "--network",
    "none",
    "--memory",
    "64m",
    "--cpus",
    "0.1",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
  ]),
  entrypoint: "node",
  argv: Object.freeze(["-e", "setInterval(()=>{},1000)"]),
});

async function syncDirectory(path: string) {
  const file = await open(path, "r");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

async function command(name: "docker" | "ps", args: readonly string[]) {
  try {
    return (
      await execute(name, [...args], { encoding: "utf8", timeout: 15000, maxBuffer: 1024 * 1024 })
    ).stdout.trim();
  } catch {
    throw new Error("CONTROL_V6_NATIVE_COMMAND_UNCONFIRMED");
  }
}
async function client(config: ClientConfig, readonly = false) {
  const value = new Client({
    ...config,
    connectionTimeoutMillis: 1000,
    statement_timeout: 2000,
    query_timeout: 3000,
    application_name: "pqe.v6.native.owner",
    options:
      "-c lock_timeout=500 -c idle_in_transaction_session_timeout=2000 -c transaction_timeout=10000 -c timezone=UTC",
  });
  value.on("error", () => {
    failedClients.add(value);
  });
  try {
    await value.connect();
    if (readonly) {
      await value.query("SET default_transaction_read_only=on");
    }
    return value;
  } catch (error) {
    await value.end().catch(() => undefined);
    throw error;
  }
}
async function verifyClient(value: Client, profile: keyof typeof profiles, role: string) {
  const expected = profiles[profile];
  assert.equal(failedClients.has(value), false, "CONTROL_V6_NATIVE_CLIENT_TRANSPORT_FAILED");
  const stream: unknown = Reflect.get(value.connection, "stream");
  assert.ok(stream instanceof TLSSocket && stream.authorized);
  assert.deepEqual(
    (
      await value.query<
        Record<string, unknown>
      >(`SELECT current_database() AS database,current_user AS role,
    current_setting('server_version_num')::integer AS version,(SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS id,
    (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS tls,current_setting('max_connections')::integer AS maximum`)
    ).rows[0],
    {
      database: expected.database,
      role,
      version: expected.version,
      id: expected.id,
      tls: true,
      maximum: 64,
    },
  );
}
/** One fresh owned generation and at most eight conservative operator units per target. */
export async function runGuardedControlV6Native(
  t: TestContext,
  target: Target,
  sourceFreeze: ControlV6SourceFreeze,
) {
  const nativeStartedAt = performance.now();
  const phaseTimings: {
    preparationInventoryMs: number | null;
    cleanupInventoryMs: number | null;
    guardChecks: number;
    guardCheckMs: number;
    totalMs: number | null;
  } = {
    preparationInventoryMs: null,
    cleanupInventoryMs: null,
    guardChecks: 0,
    guardCheckMs: 0,
    totalMs: null,
  };

  assert.equal(process.env.PQE_PRO_QUALIFICATION_SET, activeQualification.qualificationSet);
  const targetProfile = target === "control-pg17" ? "control" : "pg18";
  const sourceProfile = target === "control-pg17" ? "pg17" : "pg18";
  const originalAttestationSql = legacyInstallerAttestationSql();
  await checkControlV6SourceFreeze(sourceFreeze);
  const qualifiedWorkerArtifact = await latestProductionWorkerArtifact();
  const runId = randomUUID();
  const runDirectory = join(directory, "runs", runId);
  const guards = await acquireControlV6NativeGuards(runId);
  let knownRetired: Awaited<ReturnType<typeof loadControlV6RetiredState>> = [];
  let knownControlRetired: Awaited<ReturnType<typeof loadControlV6RetiredState>> = [];
  let oldHistoryPresent: boolean | undefined;
  let freshControlObserved = false;
  const checkpoints: unknown[] = [];
  let globalHistory: unknown;
  let protectedPg18Ledger: unknown;
  let protectedControlLedger: unknown;
  let protectedControlBudgets: unknown;
  let initializedControlServer: string | undefined;
  const ownUnscopedCommands: string[] = [];
  let ownedGeneration: string | undefined;
  let owner: Client | undefined;
  let observer: Client | undefined;
  let store: PostgresCoordinationStore | undefined;
  let service: CoordinationService | undefined;
  let renewalClock: NativeRenewalClock | undefined;
  let originalToken: AuthorityToken | undefined;
  let caseOwnerPending = false;
  let retirementAttempted = false;
  let cleanupReceipt: RuntimeReceipt | undefined;
  let positiveFailureRetirement:
    "not_attempted" | "not_eligible" | "confirmed" | "failed_or_uncertain" = "not_attempted";
  let firstControlFailure: ReturnType<typeof nativeControlFailureSnapshot> | undefined;
  let probe: PostgresSettlementProbe | undefined;
  let fencer: DockerRuntimeFencer | undefined;
  let binding: GuardedControlV6NativeFixture["binding"] | undefined;
  let creationAttempted = false;
  let admissionAttempted = false;
  let budgetInitializationAttempted = false;
  let budgetInitializationConfirmed = false;
  let admitted = false;
  let retired = false;
  let sourceAbsenceConfirmedForRetirement = false;
  let acquisitionUncertain = false;
  let admissionOpen = true;
  let active: BoundedPostgresClient | undefined;
  const identities: Identity[] = [];
  let result: unknown;
  const failed: string[] = [];
  let passed = false;
  let finalPassed: boolean;
  let primaryFailureObserved = false;
  let primaryFailure: unknown;
  let runDirectoryCreated = false;
  let guardsReleased = false;
  let inventoryProfile: "control" | "pg17" | "pg18" | undefined;
  let finalAuditPhase: FinalAuditPhase = "guard_custody";
  let finalAuditFailureRecorded = false;

  function retainPrimaryFailure(error: unknown) {
    if (!primaryFailureObserved) {
      primaryFailure = error;
      primaryFailureObserved = true;
    }
  }

  async function write(name: string, value: unknown) {
    const text = JSON.stringify(value, null, 2) + "\n";
    assert.ok(Buffer.byteLength(text) <= 2 * 1024 * 1024);
    const file = await open(join(runDirectory, name), "wx", 0o600);
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    await syncDirectory(runDirectory);
  }
  async function locksIntact() {
    const startedAt = performance.now();

    try {
      await guards.check();
    } finally {
      phaseTimings.guardChecks += 1;
      phaseTimings.guardCheckMs += performance.now() - startedAt;
    }
  }
  async function history(
    value: Client,
    assertQuiescent: () => Promise<void>,
    verifyBoundary: () => Promise<void>,
  ) {
    const excluded = target === "control-pg17" ? ownedGeneration : undefined;
    const ownCommands = target === "control-pg17" ? ownUnscopedCommands : [];

    await assertQuiescent();
    const fingerprint = await auditRetainedControlLedger({
      owner: value,
      expected: { database: profileTarget("control").database, id: profiles.control.id },
      excludedGeneration: excluded,
      ownUnscopedCommands: ownCommands,
      verifyBoundary,
    });
    await assertQuiescent();
    const budgetFingerprint = (
      await value.query<Record<string, unknown>>({
        text: "SELECT server_id::text,md5(row_to_json(b)::text) AS row_hash,xmin::text FROM pqe_control.budgets b WHERE ($1::uuid IS NULL OR server_id<>$1) ORDER BY server_id",
        values: [initializedControlServer ?? null],
      })
    ).rows;
    if (protectedControlLedger === undefined) {
      assert.equal(creationAttempted, false, "CONTROL_V6_BASELINE_AFTER_RUNTIME_ATTEMPT");
      assert.equal(admissionAttempted, false, "CONTROL_V6_BASELINE_AFTER_ADMISSION_ATTEMPT");
      assert.equal(excluded, undefined, "CONTROL_V6_BASELINE_EXCLUDES_GENERATION");
      assert.deepEqual(ownCommands, [], "CONTROL_V6_BASELINE_EXCLUDES_COMMANDS");

      await write("protected-control-baseline.json", {
        version: 1,
        target,
        phase: "before_actors",
        sourceSha256: sourceFreeze.sha256,
        fingerprint,
        budgetFingerprint,
      });
      protectedControlLedger = fingerprint;
      protectedControlBudgets = budgetFingerprint;
    } else {
      assert.deepEqual(
        fingerprint,
        protectedControlLedger,
        "CONTROL_V6_PREEXISTING_CONTROL_ROWS_CHANGED",
      );
      assert.deepEqual(
        budgetFingerprint,
        protectedControlBudgets,
        "CONTROL_V6_PREEXISTING_CONTROL_BUDGETS_CHANGED",
      );

      await write("protected-control-final.json", {
        version: 1,
        target,
        phase: "after_all_actors_close",
        sourceSha256: sourceFreeze.sha256,
        excludedGeneration: excluded ?? null,
        excludedCommands: ownCommands,
        fingerprint,
        budgetFingerprint,
        comparisonPassed: true,
      });
    }
    const oldId = "2dd961e7-ed62-48dd-ba46-3ffbea2611af";
    const oldRows = (
      await value.query<Record<string, unknown>>({
        text: `SELECT g.xmin::text AS generation_version,encode(sha256(convert_to(row_to_json(g)::text,'UTF8')),'hex') AS generation_hash,
      o.xmin::text AS operation_version,encode(sha256(convert_to(row_to_json(o)::text,'UTF8')),'hex') AS operation_hash,o.resource_identity IS NULL AS unidentified
      FROM pqe_control.generations g JOIN pqe_control.operations o ON o.generation=g.id WHERE g.id=$1 AND o.operation_id=$2`,
        values: [oldId, "f1e8f655-84c4-4681-97e3-b0f5f8926068:labels:2792"],
      })
    ).rows;
    const present = oldRows.length > 0;
    oldHistoryPresent ??= present;
    assert.equal(present, oldHistoryPresent, "CONTROL_V6_OLD_HISTORY_PRESENCE_CHANGED");
    if (!present) {
      const sharedOwnerPublicKey = await sharedControlV6OwnerPublicKey();
      const operationFingerprint = fingerprint.find((entry) => entry.relation === "operations");
      assert.ok(operationFingerprint, "CONTROL_V6_HISTORY_OPERATION_FINGERPRINT_MISSING");

      const retired = await validateSharedControlV6History(value, {
        known: knownControlRetired,
        expectedOperationCount: operationFingerprint.count,
        runtimeId: guards.runtimeId,
        sourceServerIds: [profiles.pg17.id, profiles.pg18.id],
        ...(qualifiedWorkerArtifact
          ? {
              qualifiedWorkerArtifact: {
                artifactHash: qualifiedWorkerArtifact.artifactHash,
                image: qualifiedWorkerArtifact.image,
              },
            }
          : {}),
        ...(sharedOwnerPublicKey ? { sharedOwnerPublicKey } : {}),
        ...(excluded ? { currentGeneration: excluded } : {}),
      });
      const unsettled = await value.query<Record<string, unknown>>({
        text: "SELECT count(*)::integer AS count FROM pqe_control.operations WHERE phase<>'settled' AND ($1::uuid IS NULL OR generation<>$1)",
        values: [excluded ?? null],
      });
      assert.equal(unsettled.rows[0]?.count, 0);
      if (retired === 0 && ownedGeneration === undefined) {
        await assertControlV6EmptyLedger(value);
        freshControlObserved = true;
      }
      return;
    }
    assert.deepEqual(oldRows, [
      {
        generation_version: "31140",
        generation_hash: "402ff715d38019aa494f9c6539c92b013fdcf440bd228d1c59ee02d218a0595a",
        operation_version: "30961",
        operation_hash: "d500edff6a5af8a62d087922d40a7393ad26163160bf5d131e26f4254b476b4c",
        unidentified: true,
      },
    ]);
    assert.deepEqual(
      (
        await value.query<Record<string, unknown>>({
          text: "SELECT server_id::text,units,xmin::text AS version FROM pqe_control.allocations WHERE generation=$1 ORDER BY server_id",
          values: [oldId],
        })
      ).rows,
      [
        { server_id: "5423952c-903d-430f-8c2a-fc4e9de4c291", units: 6, version: "4147" },
        { server_id: profiles.pg17.id, units: 13, version: "4147" },
      ],
    );
    const rows = (
      await value.query<Record<string, unknown>>(
        "SELECT generation::text,operation_id,xmin::text AS version,encode(sha256(convert_to(row_to_json(o)::text,'UTF8')),'hex') AS hash FROM pqe_control.operations o WHERE unknown_remote_outcomes>0 ORDER BY generation,operation_id LIMIT 10",
      )
    ).rows;
    assert.equal(rows.length, 9);
    if (globalHistory === undefined) {
      globalHistory = rows;
    } else {
      assert.deepEqual(rows, globalHistory);
    }
  }
  function assertNativeWorkActive(): void {
    t.signal.throwIfAborted();
  }
  async function inventory(purpose: "preparation" | "cleanup") {
    const assertReadCustody = () =>
      checkNativeReadBoundary({
        signal: t.signal,
        purpose,
        checkCustody: () => guards.checkCustody(),
      });

    await assertReadCustody();
    await observeNativeReadSet([locksIntact(), checkControlV6SourceFreeze(sourceFreeze)]);

    const inventoryProfiles = ["control", "pg17", "pg18"] as const;
    // Each physical server owns one observer; every observer closes before failure or admission.
    const inventoryResults = await Promise.allSettled(
      inventoryProfiles.map(async (name) => {
        const temporary = await client(await connectionConfig(name, "pqe_pro_owner"), true);
        await withNativeInventoryClient({
          work: async () => {
            await verifyClient(temporary, name, "pqe_pro_owner");
            assert.deepEqual(
              (
                await temporary.query<Record<string, unknown>>(
                  "SELECT count(*)::integer AS backends,count(*) FILTER(WHERE xact_start IS NOT NULL)::integer AS transactions FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()",
                )
              ).rows[0],
              { backends: 0, transactions: 0 },
            );

            if (name === "control") {
              assert.equal(
                (
                  await temporary.query<Record<string, unknown>>(
                    "SELECT pg_try_advisory_lock(1347503414,6) AS locked",
                  )
                ).rows[0]?.locked,
                true,
                "CONTROL_V6_NATIVE_INVENTORY_MUTEX_BUSY",
              );
              await history(
                temporary,
                () => fingerprintQuiescenceGuard(temporary, name, assertReadCustody),
                assertReadCustody,
              );
            }

            if (name === "pg18" && target === "pg18-control-only") {
              assert.equal(
                (
                  await temporary.query<Record<string, unknown>>(
                    "SELECT pg_try_advisory_lock(1347503414,6) AS locked",
                  )
                ).rows[0]?.locked,
                true,
                "CONTROL_V6_NATIVE_INVENTORY_MUTEX_BUSY",
              );
              await validatePg18RetiredState(temporary, knownRetired, ownedGeneration);

              const fingerprint = await controlV6RetiredLedgerFingerprint(
                temporary,
                ownedGeneration,
                ownUnscopedCommands,
                () => fingerprintQuiescenceGuard(temporary, name, assertReadCustody),
                "quiescent",
              );
              if (protectedPg18Ledger === undefined) {
                assert.equal(
                  creationAttempted,
                  false,
                  "CONTROL_V6_PG18_BASELINE_AFTER_RUNTIME_ATTEMPT",
                );
                assert.equal(
                  admissionAttempted,
                  false,
                  "CONTROL_V6_PG18_BASELINE_AFTER_ADMISSION_ATTEMPT",
                );
                assert.equal(
                  ownedGeneration,
                  undefined,
                  "CONTROL_V6_PG18_BASELINE_EXCLUDES_GENERATION",
                );
                assert.deepEqual(
                  ownUnscopedCommands,
                  [],
                  "CONTROL_V6_PG18_BASELINE_EXCLUDES_COMMANDS",
                );

                await write("protected-pg18-baseline.json", {
                  version: 1,
                  target,
                  phase: "before_actors",
                  sourceSha256: sourceFreeze.sha256,
                  fingerprint,
                });
                protectedPg18Ledger = fingerprint;
              } else {
                assert.deepEqual(
                  fingerprint,
                  protectedPg18Ledger,
                  "CONTROL_V6_PREEXISTING_PG18_ROWS_CHANGED",
                );

                await write("protected-pg18-final.json", {
                  version: 1,
                  target,
                  phase: "after_all_actors_close",
                  sourceSha256: sourceFreeze.sha256,
                  excludedGeneration: ownedGeneration ?? null,
                  excludedCommands: ownUnscopedCommands,
                  fingerprint,
                  comparisonPassed: true,
                });
              }
            }
          },
          close: () => temporary.end(),
          transportFailed: () => failedClients.has(temporary),
        });
      }),
    );

    for (const [index, observation] of inventoryResults.entries()) {
      if (observation.status === "rejected") {
        const profile = inventoryProfiles[index];
        assert.ok(profile, "CONTROL_V6_NATIVE_INVENTORY_RESULT_PROFILE");
        inventoryProfile = profile;

        throw observation.reason;
      }
    }

    inventoryProfile = undefined;
    await observeNativeReadSet([checkControlV6SourceFreeze(sourceFreeze), locksIntact()]);
    await assertReadCustody();
  }
  try {
    knownRetired = await loadControlV6RetiredState(target);
    knownControlRetired =
      target === "control-pg17" ? knownRetired : await loadControlV6RetiredState("control-pg17");
    await prepareControlV6PrivateDirectory(runDirectory);
    runDirectoryCreated = true;
    await assertControlV6NoPeers(guards.ancestorPids);
    // All profile/config/role/bootstrap sessions finish BEFORE actors; no ninth session later.
    assertNativeWorkActive();
    await observeNativeReadSet(
      (["control", "pg17", "pg18"] as const).map(async (name) => {
        const p = await guardProfile(name);
        assert.equal(p.id, profiles[name].id);
        assert.equal(p.port, profiles[name].port);
        assert.equal(p.database, profiles[name].database);
        assert.equal(p.directory, resolve(activeQualification.root, name));
        await assertControlV6Storage(name, p);
        assert.equal(profileTarget(name).id, p.id);
      }),
    );
    assertNativeWorkActive();

    const generation = randomUUID();
    // At most three temporary metadata sessions share PG18, within its eight operator units.
    const [config, source, ownerConfig, tlsProfile] = await observeNativeReadSet([
      controlV6FixtureConfig(targetProfile),
      sourceConfig(sourceProfile, "data", generation),
      connectionConfig(targetProfile, "pqe_pro_owner"),
      guardProfile(sourceProfile),
    ]);
    const tls = {
      ca: source.ca,
      cert: await readFile(join(tlsProfile.directory, "server.crt"), "utf8"),
      key: await readFile(join(tlsProfile.directory, "server.key"), "utf8"),
    };
    const preparationInventoryStartedAt = performance.now();
    await inventory("preparation");
    phaseTimings.preparationInventoryMs = performance.now() - preparationInventoryStartedAt;
    assertNativeWorkActive();
    checkpoints.push({
      phase: "before_actors",
      scope: "full_control_history_observed",
      allThreePhysicalServersOtherClients: 0,
      allThreePhysicalServersOtherTransactions: 0,
      oldNullDebt13And6Preserved: oldHistoryPresent === true,
      historyMode: oldHistoryPresent
        ? "retained_original_rc3_debt"
        : "fresh_or_verified_completed_native_fixture",
      historicalUnknownRows: oldHistoryPresent ? 9 : 0,
    });
    const key = randomBytes(32);
    const keyFile = await open(join(runDirectory, "fencer-key"), "wx", 0o600);
    try {
      await keyFile.writeFile(key);
      await keyFile.sync();
    } finally {
      await keyFile.close();
    }
    assert.equal(referenceNodeImage, idleRecipe.image);
    const artifactHash = hash(JSON.stringify(idleRecipe));
    assert.equal(artifactHash, controlV6NativeArtifactHash, "CONTROL_V6_NATIVE_RECIPE_CHANGED");
    fencer = new DockerRuntimeFencer(
      key,
      new Map([[artifactHash, referenceNodeImage]]),
      new FileFencingJournal(join(runDirectory, "fencing"), key),
      qualificationFencerTarget(),
    );
    // Inspect first and disallow pulling: no network/image acquisition is an execution side effect.
    const localImage: unknown = JSON.parse(
      await command("docker", ["image", "inspect", referenceNodeImage, "--format", "{{json .Id}}"]),
    );
    assert.equal(localImage, referenceNodeImage);
    probe = new PostgresSettlementProbe([source]);
    store = new PostgresCoordinationStore(config, fencer, probe);
    owner = await client(ownerConfig);
    observer = await client(ownerConfig, true);
    await verifyClient(owner, targetProfile, "pqe_pro_owner");
    await verifyClient(observer, targetProfile, "pqe_pro_owner");
    const fingerprintEncoding = await verifyControlV6FingerprintEncoding(observer);
    t.diagnostic(
      "database-local heap fingerprint:22 SQL values prove full row/xmin/tuple sensitivity; actual caller transaction and lock preserved; zero ledger writes",
    );
    assert.equal(
      (
        await owner.query<Record<string, unknown>>(
          "SELECT pg_try_advisory_lock(1347503414,6) AS locked",
        )
      ).rows[0]?.locked,
      true,
    );
    const lockOwnerPid = z
      .number()
      .int()
      .positive()
      .parse(
        (await owner.query<Record<string, unknown>>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid,
      );
    ownedGeneration = generation;
    const budgetBefore = (
      await observer.query<Record<string, unknown>>(
        "SELECT server_id::text,md5(row_to_json(b)::text) AS row_hash,xmin::text FROM pqe_control.budgets b ORDER BY server_id",
      )
    ).rows;
    await store.verify();
    const attestation = await runFunctionAttestationNative(owner, config.user);
    t.diagnostic(
      JSON.stringify({ phase: "bounded_function_attestation", sourceProfile, ...attestation }),
    );
    const serviceClock = new NativeRenewalClock();
    renewalClock = serviceClock;
    const originalRenew = store.renew.bind(store);
    t.mock.method(store, "renew", (authority: AuthorityToken) =>
      serviceClock.ownRenewal(() => originalRenew(authority)),
    );
    service = new CoordinationService(store, serviceClock, 1000);
    assertNativeWorkActive();
    assert.equal(await service.elect(randomUUID()), true);
    const token = service.token;
    assert.ok(token);
    originalToken = token;
    if (target === "pg18-control-only") {
      await validatePg18RetiredState(observer, knownRetired);
    }
    if (budgetBefore.length === 0) {
      if (target === "control-pg17") {
        assert.equal(freshControlObserved, true);
      }
      await assertControlV6EmptyLedger(observer);
      const commandId = randomUUID();
      ownUnscopedCommands.push(commandId);
      if (target === "control-pg17") {
        initializedControlServer = source.serverId;
      }
      assertNativeWorkActive();
      budgetInitializationAttempted = true;
      await store.configureBudget(token, commandId, {
        serverId: source.serverId,
        maxUnits: 64,
        operationsReserve: 8,
        controllerUnits: 3,
        generationUnits: 13,
      });
      budgetInitializationConfirmed = true;
    }
    assert.deepEqual(
      (
        await observer.query<Record<string, unknown>>({
          text: "SELECT server_id::text,max_units,operations_reserve,controller_units,generation_units FROM pqe_control.budgets WHERE server_id=$1",
          values: [source.serverId],
        })
      ).rows,
      [
        {
          server_id: source.serverId,
          max_units: 64,
          operations_reserve: 8,
          controller_units: 3,
          generation_units: 13,
        },
      ],
    );
    const budgetExpected = (
      await observer.query<Record<string, unknown>>(
        "SELECT server_id::text,md5(row_to_json(b)::text) AS row_hash,xmin::text FROM pqe_control.budgets b ORDER BY server_id",
      )
    ).rows;
    if (budgetBefore.length > 0) {
      assert.deepEqual(budgetExpected, budgetBefore, "CONTROL_V6_EXISTING_BUDGET_NEVER_REWRITTEN");
    }
    const runtimeId = await fencer.runtimeId();
    const createArguments = [
      "create",
      "--pull",
      idleRecipe.pull,
      "--label",
      "org.pqe.project=progressive-query-engine",
      "--label",
      "org.pqe.role=pro-worker",
      "--label",
      "org.pqe.component=v6-native-idle",
      "--label",
      `org.pqe.generation=${generation}`,
      "--label",
      `org.pqe.artifact=${artifactHash}`,
      ...idleRecipe.isolation,
      "--entrypoint",
      idleRecipe.entrypoint,
      idleRecipe.image,
      ...idleRecipe.argv,
    ];
    await write("planned-runtime.json", {
      version: 1,
      generation,
      runtimeId,
      artifactHash,
      image: idleRecipe.image,
      recipe: idleRecipe,
      command: { executable: "docker", arguments: createArguments },
      creationAttempted: false,
      applicationReleaseClaim: false,
    });
    assertNativeWorkActive();
    creationAttempted = true;
    const containerId = await command("docker", createArguments);
    assert.match(containerId, /^[a-f0-9]{64}$/u);
    binding = { generation, runtimeId, containerId, artifactHash, bootId: randomUUID() };
    const credential = randomBytes(32).toString("hex");
    // Private owner-only recovery state; never copy credentials into result/evidence or logs.
    await write("private-owner.json", { binding, credential });
    assertNativeWorkActive();
    admissionAttempted = true;
    await store.admit(token, randomUUID(), {
      id: generation,
      runtimeId,
      containerId,
      artifactHash,
      tokenHash: hash(credential),
      allocations: [{ serverId: source.serverId, units: 13 }],
    });
    admitted = true;
    assertNativeWorkActive();
    await command("docker", ["start", containerId]);
    assertNativeWorkActive();
    const boot = await service.dispatch(
      { kind: "boot", commandId: randomUUID(), body: binding },
      credential,
    );
    assert.equal(boot.ok, true);
    const actualStore = store;
    const actualProbe = probe;
    const actualFencer = fencer;
    const actualObserver = observer;
    const physicalBinding = binding;
    const runtimeBinding = { generation, runtimeId, containerId, artifactHash };

    // Full old-row/xmin audits belong to inventory() before actors and after close.
    async function checkpoint() {
      await locksIntact();
      assert.deepEqual(
        (
          await actualObserver.query<Record<string, unknown>>(
            "SELECT server_id::text,md5(row_to_json(b)::text) AS row_hash,xmin::text FROM pqe_control.budgets b ORDER BY server_id",
          )
        ).rows,
        budgetExpected,
      );

      checkpoints.push({
        phase: "in_stage",
        scope: "owned_file_guards_and_exact_budget_rows",
        inStageGlobalSqlSample: false,
        exactOwnedFileGuardsChecked: true,
        exactBudgetRowsAndXminChecked: true,
      });
    }

    const fixture: GuardedControlV6NativeFixture = {
      proof: {
        qualificationSet: activeQualification.qualificationSet,
        target,
        sourceProfile,
        exclusiveOwnershipVerified: true,
        existingOperationsReserve: 8,
        conservativeStoreUnits: 4,
        lockOwnerUnits: 1,
        observerUnits: 1,
        metadataBackendUnits: 1,
        settlementProbeUnits: 1,
        maximumUnits: 8,
        newGenerationCount: 1,
        applicationWorkers: 0,
        applicationLoad: 0,
      },
      config,
      store: actualStore,
      service,
      token,
      binding: physicalBinding,
      credential,
      lockOwner: owner,
      observer: actualObserver,
      lockOwnerPid,
      probe: actualProbe,
      fencer: actualFencer,
      originalAttestationSql,
      tls,
      assertOwnershipCheckpoint: checkpoint,
      async renewAtBoundary() {
        // Every caller is outside its intentional SQL-lock scope and has observed prior originals.
        const ranScheduled = await serviceClock.runDueAtBoundary();
        if (!ranScheduled) {
          await actualStore.renew(token);
        }
        assert.equal(fixture.service.ready, true, "NATIVE_SERVICE_NOT_READY_AFTER_RENEWAL");
        assert.deepEqual(fixture.service.token, token);
      },
      noteCleanupFailure(stage) {
        failed.push(stage);
      },
      async acquireMetadataAfterIntent(receipt) {
        assertNativeWorkActive();
        assert.ok(admissionOpen && !active && !acquisitionUncertain);
        assert.equal(receipt.generation, generation);
        assert.equal(
          (
            await actualObserver.query<Record<string, unknown>>({
              text: "SELECT phase FROM pqe_control.operations WHERE generation=$1 AND operation_id=$2 AND source_id=$3",
              values: [generation, receipt.operationId, receipt.sourceId],
            })
          ).rows[0]?.phase,
          "acquiring",
        );

        assertNativeWorkActive();
        const value = new BoundedPostgresClient({
          host: source.host,
          port: source.port,
          database: source.database,
          user: source.user,
          password: source.password,
          ssl: {
            ca: source.ca,
            servername: source.servername,
            rejectUnauthorized: true,
            minVersion: "TLSv1.2",
          },
          application_name: `pqe.pro.${generation}`,
          connectionTimeoutMillis: 250,
          statement_timeout: 250,
          query_timeout: 500,
          options: "-c default_transaction_read_only=on -c timezone=UTC",
        });
        active = value;
        try {
          await value.connect();
          await verifyClient(value, sourceProfile, "pqe_pro_reader");
          const row = z
            .strictObject({
              pid: z.number().int().positive(),
              backendStart: z.string().min(1).max(64),
              readonly: z.literal("on"),
              safeRole: z.literal(true),
            })
            .parse(
              (
                await value.query<
                  Record<string, unknown>
                >(`SELECT pg_backend_pid() AS pid,(SELECT backend_start::text FROM pg_stat_activity WHERE pid=pg_backend_pid()) AS "backendStart",current_setting('transaction_read_only') AS readonly,
            NOT (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole) AS "safeRole" FROM pg_roles WHERE rolname=current_user`)
              ).rows[0],
            );
          assert.equal(Reflect.get(value, "processID"), row.pid);
          const identity: Identity = {
            serverId: source.serverId,
            database: source.database,
            role: source.user,
            pid: row.pid,
            backendStart: row.backendStart,
            generation,
          };
          identities.push(identity);
          let closed: Promise<void> | undefined;
          return {
            client: value,
            identity,
            close: () =>
              (closed ??= value.end().then(() => {
                if (active === value) {
                  active = undefined;
                }
              })),
          };
        } catch (error) {
          acquisitionUncertain = true;
          await value.end().catch(() => undefined);
          if (active === value) {
            active = undefined;
          }
          throw error;
        }
      },
      async fenceAndRetireOwnGeneration() {
        admissionOpen = false;
        assert.ok(!active && !acquisitionUncertain);
        assert.equal(await actualProbe.verifyAll(identities), true);
        sourceAbsenceConfirmedForRetirement = true;
        await checkpoint();
        const receipt = await actualFencer.fence(runtimeBinding);
        cleanupReceipt = receipt;
        assert.equal(await actualFencer.verify(receipt), true);
        retirementAttempted = true;
        const retirementBarrier = await runScopedControlV7Retirement(fixture, async () => {
          await actualStore.retire(token, randomUUID(), receipt);
          retired = true;
        });
        checkpoints.push(retirementBarrier);
        return receipt;
      },
    };
    caseOwnerPending = true;
    try {
      assertNativeWorkActive();
      const authorityLease = await runAuthorityLeaseLockNative(fixture);
      assertNativeWorkActive();
      const registeredSession = await runRegisteredSessionNative(t, fixture);
      assertNativeWorkActive();
      const lookup = await runControlOutcomeLookupNative(fixture);
      assertNativeWorkActive();
      const extraBefore = await runBudgetAfterWaitProof(fixture);
      assertNativeWorkActive();
      const scopedLocks = await runScopedControlV7Native(fixture);
      assertNativeWorkActive();
      const core = await runControlV6NativeScenarios(t, fixture);
      assertNativeWorkActive();
      const extraAfter = await runTerminalAuthorityLeaseProof(fixture, core.legacyReplay);
      assertNativeWorkActive();
      const commandFencing = await runScopedControlV7Terminal(fixture, core.legacyReplay);
      result = {
        authorityLease,
        registeredSession,
        outcomeLookup: lookup,
        core,
        fingerprintEncoding,
        additionalBarriers: {
          reviewedAndExecuted: true,
          before: extraBefore,
          scopedLocks,
          after: extraAfter,
          commandFencing,
        },
        checkpoints,
      };
    } finally {
      // Both case helpers observe their originals in finally; HTTPS cleanup failures are separately marked.
      caseOwnerPending = false;
    }
    assert.equal(retired, true);
    passed = true;
  } catch (error) {
    retainPrimaryFailure(error);
    try {
      firstControlFailure = nativeControlFailureSnapshot({
        error,
        service,
        originalToken,
        store,
        renewal: renewalClock,
      });
      if (runDirectoryCreated) {
        await write("first-control-failure.json", firstControlFailure);
      }
    } catch {
      failed.push("first_control_failure_snapshot_unconfirmed");
    }
  } finally {
    admissionOpen = false;
    if (active) {
      try {
        await active.end();
        active = undefined;
      } catch {
        failed.push("metadata_close");
      }
    }
    try {
      await owner?.query("ROLLBACK");
    } catch {
      failed.push("owner_rollback");
    }
    // One-shot cleanup of only this run: no election, operation settlement, lease rewrite or retry.
    if (primaryFailureObserved && !retired) {
      positiveFailureRetirement = "not_eligible";
      if (
        admitted &&
        !acquisitionUncertain &&
        !active &&
        !caseOwnerPending &&
        !retirementAttempted &&
        failed.length === 0 &&
        binding &&
        originalToken &&
        store?.healthy &&
        observer &&
        probe &&
        fencer
      ) {
        try {
          const pool = store.diagnostics().pool;
          assert.equal(pool.queued, 0);
          assert.equal(pool.total, pool.idle);
          assert.equal(renewalClock?.snapshot().originalRenewalPending, false);
          const ownership = z
            .strictObject({
              unsettled: z.number().int().nonnegative(),
              unknown: z.number().int().nonnegative(),
              authorityValid: z.boolean(),
            })
            .parse(
              (
                await observer.query<Record<string, unknown>>({
                  text: `SELECT (SELECT count(*)::integer FROM pqe_control.operations WHERE generation=$1 AND phase<>'settled') AS unsettled,
              (SELECT coalesce(sum(unknown_remote_outcomes),0)::integer FROM pqe_control.operations WHERE generation=$1) AS unknown,
              EXISTS(SELECT 1 FROM pqe_control.authority WHERE singleton AND owner=$2 AND epoch::text=$3 AND lease_until>clock_timestamp()) AS "authorityValid"
              FROM pqe_control.generations WHERE id=$1 AND state IN('active','draining','orphan')`,
                  values: [binding.generation, originalToken.owner, originalToken.epoch],
                })
              ).rows[0],
            );
          if (ownership.unsettled === 0 && ownership.unknown === 0 && ownership.authorityValid) {
            assert.equal(await probe.verifyAll(identities), true);
            sourceAbsenceConfirmedForRetirement = true;
            const runtime = {
              generation: binding.generation,
              runtimeId: binding.runtimeId,
              containerId: binding.containerId,
              artifactHash: binding.artifactHash,
            };
            cleanupReceipt = await fencer.fence(runtime);
            assert.equal(await fencer.verify(cleanupReceipt), true);
            retirementAttempted = true;
            await store.retire(originalToken, randomUUID(), cleanupReceipt);
            retired = true;
            positiveFailureRetirement = "confirmed";
            await write("positive-failure-retirement.json", {
              generation: binding.generation,
              originalTestStillFailed: true,
              sourceAbsenceConfirmed: true,
              unsettled: 0,
              unknown: 0,
              runtimeReceipt: cleanupReceipt,
            });
          }
        } catch {
          positiveFailureRetirement = "failed_or_uncertain";
          failed.push("one_shot_positive_failure_retirement_unconfirmed");
        }
      }
    }
    if (!retired && cleanupReceipt) {
      try {
        await write("unretired-runtime-receipt.json", cleanupReceipt);
      } catch {
        failed.push("unretired_runtime_receipt_write_unconfirmed");
      }
    }
    if (!retired && !cleanupReceipt && binding && fencer) {
      // A never-started Created container has no valid exit proof; retain it for exact owner handoff.
      // A real fence never releases this generation allocation by itself.
      try {
        const inspected: unknown = JSON.parse(
          await command("docker", ["inspect", binding.containerId]),
        );
        const runtime = z
          .array(
            z.object({
              Id: z.literal(binding.containerId),
              Image: z.literal(idleRecipe.image),
              Config: z.object({ Labels: z.record(z.string(), z.string()) }),
              HostConfig: z.object({ RestartPolicy: z.object({ Name: z.literal("no") }) }),
              State: z.object({
                Status: z.string().max(32),
                Running: z.boolean(),
                Pid: z.number().int().nonnegative(),
                ExitCode: z.number().int(),
                FinishedAt: z.string().max(64),
              }),
            }),
          )
          .length(1)
          .parse(inspected)[0];
        assert.ok(runtime);
        assert.equal(await fencer.runtimeId(), binding.runtimeId);
        for (const [label, expected] of Object.entries({
          "org.pqe.project": "progressive-query-engine",
          "org.pqe.role": "pro-worker",
          "org.pqe.component": "v6-native-idle",
          "org.pqe.generation": binding.generation,
          "org.pqe.artifact": binding.artifactHash,
        })) {
          assert.equal(runtime.Config.Labels[label], expected);
        }
        const neverStarted =
          runtime.State.Status === "created" ||
          (!runtime.State.Running &&
            (!runtime.State.FinishedAt || runtime.State.FinishedAt.startsWith("0001")));
        await write("unretired-runtime-state.json", {
          version: 1,
          binding: {
            generation: binding.generation,
            runtimeId: binding.runtimeId,
            containerId: binding.containerId,
            artifactHash: binding.artifactHash,
          },
          image: runtime.Image,
          state: runtime.State,
          neverStarted,
          creationAttempted,
          admissionAttempted,
          admitted,
          retired: false,
          allocationReleased: false,
        });
        if (neverStarted) {
          failed.push("created_runtime_retained_for_owner_handoff");
        } else {
          const receipt = await fencer.fence({
            generation: binding.generation,
            runtimeId: binding.runtimeId,
            containerId: binding.containerId,
            artifactHash: binding.artifactHash,
          });
          assert.equal(await fencer.verify(receipt), true);
          await write("unretired-runtime-receipt.json", receipt);
        }
      } catch {
        failed.push("runtime_fence_or_state_unconfirmed");
      }
    }
    if (creationAttempted && !binding) {
      failed.push("runtime_creation_unconfirmed_requires_owner_handoff");
    }
    if (budgetInitializationAttempted && !budgetInitializationConfirmed) {
      failed.push("budget_initialization_outcome_unconfirmed_requires_owner_handoff");
    }
    if (admissionAttempted && !admitted) {
      failed.push("admission_outcome_unconfirmed_requires_owner_handoff");
    }
    try {
      await service?.close();
      renewalClock?.assertIdle();
    } catch {
      failed.push("service_close");
    }
    try {
      await store?.close();
    } catch {
      failed.push("store_close");
    }
    try {
      await probe?.close();
    } catch {
      failed.push("probe_close");
    }
    try {
      await observer?.end();
      if (observer) {
        assert.equal(failedClients.has(observer), false);
      }
    } catch {
      failed.push("observer_close");
    }
    try {
      await owner?.end();
      if (owner) {
        assert.equal(failedClients.has(owner), false);
      }
    } catch {
      failed.push("owner_close");
    }
    try {
      await locksIntact();
      finalAuditPhase = "inventory";
      const cleanupInventoryStartedAt = performance.now();
      await inventory("cleanup");
      phaseTimings.cleanupInventoryMs = performance.now() - cleanupInventoryStartedAt;
      checkpoints.push({
        phase: "after_all_actors_close",
        scope: "full_control_history_observed",
        allThreePhysicalServersOtherClients: 0,
        allThreePhysicalServersOtherTransactions: 0,
        oldNullDebt13And6Preserved: oldHistoryPresent === true,
        historyMode: oldHistoryPresent
          ? "retained_original_rc3_debt"
          : "fresh_or_verified_completed_native_fixture",
        historicalUnknownRows: oldHistoryPresent ? 9 : 0,
      });
      finalAuditPhase = "peer_absence";
      await assertControlV6NoPeers(guards.ancestorPids);
      finalAuditPhase = "source_freeze";
      await checkControlV6SourceFreeze(sourceFreeze);
      finalAuditPhase = "final_lock_check";
      await locksIntact();
    } catch (error) {
      failed.push("independent_final_absence_history_or_freeze");
      retainPrimaryFailure(error);

      try {
        await write("final-audit-failure.json", {
          phase: finalAuditPhase,
          profile: finalAuditPhase === "inventory" ? (inventoryProfile ?? null) : null,
          diagnostic: nativeControlFailureSnapshot({
            error,
            service,
            originalToken,
            store,
            renewal: renewalClock,
          }),
        });
        finalAuditFailureRecorded = true;
      } catch {
        failed.push("final_audit_failure_snapshot_unconfirmed");
      }
    }
    const noRuntimeOrAdmissionAttempt = !creationAttempted && !admissionAttempted;
    const positiveOwnRetirement = retired && sourceAbsenceConfirmedForRetirement;
    const safeToRelease =
      (noRuntimeOrAdmissionAttempt || positiveOwnRetirement) &&
      !acquisitionUncertain &&
      failed.length === 0;
    // A completed positive state is published before guards are released; failures remain charged.
    if (safeToRelease) {
      try {
        if (retired && binding && fencer) {
          await saveControlV6RetiredState(target, binding, fencer, runId, sourceFreeze);
        }
        await write("guard-release-ready.json", {
          target,
          retiredOwnGeneration: retired,
          sourceAbsenceConfirmedForRetirement,
          releasePermitted: true,
          result,
          checkpoints,
        });
        await guards.release();
        guardsReleased = true;
      } catch (error) {
        failed.push("exact_guard_release_unconfirmed");
        retainPrimaryFailure(error);
      }
    }

    try {
      await guards.closeHandles();
    } catch (error) {
      failed.push("guard_handles_close_unconfirmed");
      retainPrimaryFailure(error);
    }

    finalPassed =
      passed && !t.signal.aborted && safeToRelease && guardsReleased && failed.length === 0;
    phaseTimings.totalMs = performance.now() - nativeStartedAt;
    if (runDirectoryCreated) {
      try {
        await write("outcome.json", {
          passed: finalPassed,
          phaseTimings,
          target,
          retiredOwnGeneration: retired,
          sourceAbsenceConfirmedForRetirement,
          creationAttempted,
          admissionAttempted,
          admitted,
          acquisitionUncertain,
          budgetInitializationAttempted,
          budgetInitializationConfirmed,
          conservativeReservedUnits: 8,
          physicalPeakSampled: false,
          businessCalls: 0,
          failureStages: failed,
          firstControlFailure,
          finalAuditFailureRecorded,
          positiveFailureRetirement,
          guardReleaseConfirmed: guardsReleased,
          guards: guards.description(),
          result,
          checkpoints,
        });
      } catch (error) {
        failed.push("outcome_write_unconfirmed");
        finalPassed = false;
        retainPrimaryFailure(error);
      }
    }
  }
  if (primaryFailureObserved) {
    if (primaryFailure instanceof Error) {
      throw primaryFailure;
    }
    throw new Error("CONTROL_V6_NATIVE_NON_ERROR_FAILURE", { cause: primaryFailure });
  }
  assert.ok(finalPassed, "CONTROL_V6_NATIVE_FAILED_OR_UNCERTAIN_GUARDS_RETAINED");
  return {
    runId,
    target,
    runDirectory,
    passed: true,
    conservativeReservedUnits: 8,
    physicalPeakSampled: false,
    businessCalls: 0,
    result,
  };
}
