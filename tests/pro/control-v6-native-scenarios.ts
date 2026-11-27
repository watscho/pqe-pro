import { activeQualification } from "./active-qualification.ts";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { TLSSocket } from "node:tls";
import { Client, DatabaseError } from "pg";
import { z } from "zod";
import { AuthorityError } from "../../src/execution/application/authority-error.ts";
import { CoordinationService } from "../../src/execution/application/coordination-service.ts";
import type { AuthenticatedOperationCommand } from "../../src/execution/application/coordination-service.ts";
import type {
  AuthorityToken,
  RuntimeReceipt,
} from "../../src/execution/application/distributed-ports.ts";
import type { OperationReceipt } from "../../src/execution/application/generic-contracts.ts";
import { callContext } from "../../src/execution/application/task-boundary.ts";
import {
  operationReceiptSchema,
  runtimeBootSchema,
} from "../../src/execution/domain/control-contracts.ts";
import { systemClock } from "../../src/execution/infrastructure/clock.ts";
import { AuthorityClient } from "../../src/execution/infrastructure/coordination/client.ts";
import {
  commandHash,
  PostgresCoordinationStore,
  type CoordinationConfig,
} from "../../src/execution/infrastructure/coordination/postgres-store.ts";
import {
  controlOperationV8AttestationSql,
  controlOperationV8Definitions,
  controlOperationV8Digest,
  controlOperationV8Queries,
  controlOperationV8Version,
} from "../../src/execution/infrastructure/coordination/operation-functions.ts";
import { DockerRuntimeFencer } from "../../src/execution/infrastructure/coordination/docker-fencer.ts";
import { PostgresSettlementProbe } from "../../src/execution/infrastructure/coordination/postgres-settlement.ts";
import { BoundedPostgresClient } from "../../src/execution/infrastructure/postgres/bounded-client.ts";
import { ControlServer } from "../../src/execution/presentation/node/control-server.ts";
import { controlV6NativeRelay } from "./control-v6-native-relay.ts";
import { runScopedControlV7Transition } from "./control-v6-native-v7-barriers.ts";

const identitySchema = z.strictObject({
  serverId: z.uuid(),
  database: z.string().min(1).max(63),
  role: z.string().min(1).max(63),
  pid: z.number().int().positive(),
  backendStart: z.string().min(1).max(64),
  generation: z.uuid(),
});
type Identity = z.infer<typeof identitySchema>;

/** The old negative differs only in these two explicit owner comparisons. */
export function legacyInstallerAttestationSql(): string {
  const correctedOwners =
    "f.proowner IS DISTINCT FROM f.nspowner\n    OR f.proowner IS DISTINCT FROM (SELECT oid FROM pg_roles WHERE rolname=(SELECT installed_by FROM installation))";
  const originalOwners =
    "f.proowner <> f.nspowner OR f.proowner <> (SELECT oid FROM pg_roles WHERE rolname=(SELECT installed_by FROM installation))";
  assert.equal(controlOperationV8AttestationSql.split(correctedOwners).length, 2);
  const originalSql = controlOperationV8AttestationSql.replace(correctedOwners, originalOwners);
  assert.equal(originalSql.split(originalOwners).length, 2);
  assert.equal(
    originalSql.replace(originalOwners, correctedOwners),
    controlOperationV8AttestationSql,
  );
  return originalSql;
}

export interface OwnedMetadataBackend {
  readonly client: BoundedPostgresClient;
  readonly identity: Identity;
  /** Runner closes the original client; the actual supplied probe must then confirm absence. */
  close(): Promise<void>;
}
export interface GuardedControlV6NativeFixture {
  readonly proof: {
    readonly qualificationSet: typeof activeQualification.qualificationSet;
    readonly target: "control-pg17" | "pg18-control-only";
    readonly sourceProfile: "pg17" | "pg18";
    readonly exclusiveOwnershipVerified: true;
    readonly existingOperationsReserve: 8;
    readonly conservativeStoreUnits: 4;
    readonly lockOwnerUnits: 1;
    readonly observerUnits: 1;
    readonly metadataBackendUnits: 1;
    readonly settlementProbeUnits: 1;
    readonly maximumUnits: 8;
    readonly newGenerationCount: 1;
    readonly applicationWorkers: 0;
    readonly applicationLoad: 0;
  };
  readonly config: CoordinationConfig;
  readonly store: PostgresCoordinationStore;
  readonly service: CoordinationService;
  readonly token: AuthorityToken;
  readonly binding: z.infer<typeof runtimeBootSchema>;
  readonly credential: string;
  readonly lockOwner: Client;
  readonly observer: Client;
  readonly lockOwnerPid: number;
  readonly probe: PostgresSettlementProbe;
  readonly fencer: DockerRuntimeFencer;
  /** Bounded test-only derivation of the two original NULL-unsafe owner comparisons. */
  readonly originalAttestationSql: string;
  readonly tls: { readonly cert: string; readonly key: string; readonly ca: string };
  /** Owns exactly one predeclared real metadata slot, opened only after this durable receipt. */
  acquireMetadataAfterIntent(receipt: OperationReceipt): Promise<OwnedMetadataBackend>;
  /**
   * Checks fixed budget rows/xmin and exact file guards using existing actors only.
   * Full old-row/xmin audits belong to fixture inventory before actors and after close.
   */
  assertOwnershipCheckpoint(): Promise<void>;
  renewAtBoundary(): Promise<void>;
  /** Real owned Docker receipt + actual positive source probe; never an always-true verifier. */
  fenceAndRetireOwnGeneration(): Promise<RuntimeReceipt>;
  noteCleanupFailure(
    stage:
      | "core_owner_rollback"
      | "core_source_close"
      | "core_https_cleanup"
      | "barrier_owner_rollback"
      | "barrier_fixture_restore"
      | "barrier_resign",
  ): void;
}

const countsSchema = z.strictObject({
  operations: z.number().int().nonnegative(),
  outcomes: z.number().int().nonnegative(),
  resources: z.number().int().nonnegative(),
  operation_count: z.number().int().nonnegative(),
});
const outcomeSchema = z.strictObject({
  command_id: z.uuid(),
  command_hash: z.string(),
  outcome: z.unknown(),
  epoch: z.string(),
  scope_generation: z.uuid().nullable(),
  xmin: z.string(),
  created_at: z.string(),
});

function rejected(code: AuthorityError["code"], reason?: string) {
  return (error: unknown) => {
    assert.ok(error instanceof AuthorityError);
    assert.equal(error.disposition, "not_started");
    assert.equal(error.code, code);
    if (reason) {
      assert.ok(error.cause instanceof Error);
      assert.equal(error.cause.message, reason);
    }
    return true;
  };
}
function confirmedPgAbort(error: unknown) {
  assert.ok(error instanceof AuthorityError);
  assert.equal(error.disposition, "not_started");
  assert.equal(error.code, "CONTROL_REJECTED");
  assert.ok(error.cause instanceof DatabaseError);
  assert.ok(["57014", "55P03"].includes(error.cause.code ?? ""));
  return true;
}

/** No top-level test or execution: only the approved guarded runner may invoke this contract. */
export async function runControlV6NativeScenarios(
  t: TestContext,
  fixture: GuardedControlV6NativeFixture,
) {
  const { store, observer, lockOwner, token, binding, credential } = fixture;
  assert.ok(store instanceof PostgresCoordinationStore);
  assert.ok(fixture.service instanceof CoordinationService);
  assert.ok(observer instanceof Client && lockOwner instanceof Client);
  assert.ok(fixture.probe instanceof PostgresSettlementProbe);
  assert.ok(fixture.fencer instanceof DockerRuntimeFencer);
  assert.deepEqual(fixture.service.token, token);
  assert.equal(fixture.proof.qualificationSet, activeQualification.qualificationSet);
  assert.equal(fixture.proof.exclusiveOwnershipVerified, true);
  assert.equal(fixture.proof.maximumUnits, 8);
  assert.equal(
    fixture.proof.conservativeStoreUnits +
      fixture.proof.lockOwnerUnits +
      fixture.proof.observerUnits +
      fixture.proof.metadataBackendUnits +
      fixture.proof.settlementProbeUnits,
    8,
  );
  assert.equal(
    fixture.proof.sourceProfile,
    fixture.proof.target === "control-pg17" ? "pg17" : "pg18",
  );
  assert.equal(fixture.proof.newGenerationCount, 1);
  assert.equal(fixture.proof.applicationWorkers + fixture.proof.applicationLoad, 0);
  assert.equal(fixture.config.user, "pqe_control_writer_1");
  const target =
    fixture.proof.target === "control-pg17"
      ? {
          id: activeQualification.ids.control,
          port: activeQualification.ports.control,
          database: "pqe_pro_control",
        }
      : {
          id: activeQualification.ids.pg18,
          port: activeQualification.ports.pg18,
          database: "pqe_pro_source",
        };
  assert.equal(fixture.config.serverId, target.id);
  assert.equal(fixture.config.host, "127.0.0.1");
  assert.equal(fixture.config.port, target.port);
  assert.equal(fixture.config.database, target.database);
  assert.equal(store.healthy, true);
  runtimeBootSchema.parse(binding);
  const generation = binding.generation;
  const created: OperationReceipt[] = [];
  let source: OwnedMetadataBackend | undefined;
  let lockHeld = false;
  const ownedPromises = new Set<Promise<unknown>>();
  const barrierEvidence: unknown[] = [];
  const phaseEvidence: unknown[] = [];
  const physicalIdentities: Identity[] = [];
  function own<T>(promise: Promise<T>): Promise<T> {
    ownedPromises.add(promise);
    void promise.catch(() => undefined);
    return promise;
  }

  async function counts() {
    return countsSchema.parse(
      (
        await observer.query<Record<string, unknown>>({
          text: `SELECT operation_count,
        (SELECT count(*)::integer FROM pqe_control.operations WHERE generation=$1) AS operations,
        (SELECT count(*)::integer FROM pqe_control.outcomes WHERE scope_generation=$1) AS outcomes,
        (SELECT count(*)::integer FROM pqe_control.resources WHERE generation=$1) AS resources
        FROM pqe_control.generations WHERE id=$1`,
          values: [generation],
        })
      ).rows[0],
    );
  }
  async function outcome(commandId: string) {
    return outcomeSchema.parse(
      (
        await observer.query<Record<string, unknown>>({
          text: `SELECT command_id::text,command_hash,outcome,epoch::text,scope_generation::text,
        xmin::text,created_at::text FROM pqe_control.outcomes WHERE command_id=$1`,
          values: [commandId],
        })
      ).rows[0],
    );
  }
  async function dispatch(command: AuthenticatedOperationCommand, presented = credential) {
    return await own(store.dispatchAuthenticatedOperation(token, command, presented));
  }
  async function begin(sourceId: string, commandId = randomUUID(), operationId = randomUUID()) {
    const body = { generation, operationId, sourceId };
    const receipt = operationReceiptSchema.parse(
      await dispatch({ kind: "begin", commandId, body }),
    );
    if (!created.some((entry) => entry.operationId === receipt.operationId)) {
      created.push(receipt);
    }
    return { receipt, commandId, body };
  }
  async function settle(
    receipt: OperationReceipt,
    identity?: Identity,
    state: "settled" | "debt" = "settled",
  ) {
    await dispatch({
      kind: "settle",
      commandId: randomUUID(),
      body: {
        receipt,
        report: {
          state,
          unknownRemoteOutcomes: 0,
          ...(identity ? { resourceIdentity: identity } : {}),
        },
      },
    });
  }
  async function verifiedSource(backend: OwnedMetadataBackend): Promise<Identity> {
    assert.ok(backend.client instanceof BoundedPostgresClient);
    const identity = identitySchema.parse(backend.identity);
    assert.equal(identity.generation, generation);
    const expectedServer =
      fixture.proof.sourceProfile === "pg17"
        ? activeQualification.ids.pg17
        : activeQualification.ids.pg18;
    assert.equal(identity.serverId, expectedServer);
    assert.equal(identity.database, "pqe_pro_source");
    assert.equal(identity.role, "pqe_pro_reader");
    assert.equal(Reflect.get(backend.client, "processID"), identity.pid);
    const stream: unknown = Reflect.get(backend.client.connection, "stream");
    assert.ok(stream instanceof TLSSocket && stream.authorized);
    const actual = z
      .strictObject({
        pid: z.literal(identity.pid),
        backendStart: z.literal(identity.backendStart),
        marker: z.literal(expectedServer),
        database: z.literal(identity.database),
        role: z.literal(identity.role),
        readonly: z.literal("on"),
        version: z.number().int(),
        tls: z.literal(true),
        application: z.literal(`pqe.pro.${generation}`),
      })
      .parse(
        (
          await backend.client.query<Record<string, unknown>>(
            `SELECT pg_backend_pid() AS pid,(SELECT backend_start::text FROM pg_stat_activity WHERE pid=pg_backend_pid()) AS "backendStart",
      (SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS marker,current_database() AS database,current_user AS role,
      current_setting('transaction_read_only') AS readonly,current_setting('server_version_num')::integer AS version,
      (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS tls,current_setting('application_name') AS application`,
          )
        ).rows[0],
      );
    assert.equal(
      Math.floor(actual.version / 10000),
      fixture.proof.sourceProfile === "pg17" ? 17 : 18,
    );
    physicalIdentities.push(identity);
    return identity;
  }
  async function releaseOwnerLock() {
    if (lockHeld) {
      await lockOwner.query("ROLLBACK");
      lockHeld = false;
    }
  }
  async function generationLock() {
    await lockOwner.query("BEGIN");
    lockHeld = true;
    const locked = await lockOwner.query<Record<string, unknown>>({
      text: "SELECT id FROM pqe_control.generations WHERE id=$1 FOR UPDATE",
      values: [generation],
    });
    assert.equal(locked.rowCount, 1);
  }
  async function blocked(count: number, kind: "begin" | "acquired", outcomeWrite = false) {
    const end = performance.now() + 150;
    const rows = z
      .array(
        z.strictObject({
          pid: z.number().int().positive(),
          blockers: z.array(z.number().int()),
          outcome_write: z.boolean(),
        }),
      )
      .max(2);
    while (performance.now() < end) {
      const observed = rows.parse(
        (
          await observer.query<Record<string, unknown>>({
            text: `SELECT a.pid,pg_blocking_pids(a.pid) AS blockers,
          EXISTS(SELECT 1 FROM pg_locks l WHERE l.pid=a.pid AND l.locktype='relation'
            AND l.relation='pqe_control.outcomes'::regclass AND l.mode='RowExclusiveLock' AND NOT l.granted) AS outcome_write
          FROM pg_stat_activity a WHERE a.datname=$1 AND a.usename=$2
            AND a.application_name='pqe.pro.control' AND a.state='active' AND a.wait_event_type='Lock'
            AND a.query=$3 ORDER BY a.pid`,
            values: [
              fixture.config.database,
              fixture.config.user,
              controlOperationV8Queries[kind].text,
            ],
          })
        ).rows,
      );
      if (
        observed.length === count &&
        observed.every((row) => row.blockers.length > 0 && (!outcomeWrite || row.outcome_write))
      ) {
        assert.ok(observed.some((row) => row.blockers.includes(fixture.lockOwnerPid)));
        barrierEvidence.push({ kind, expectedWaiters: count, outcomeWrite, backends: observed });
        return observed;
      }
      await pause(1);
    }
    assert.fail(
      "Both original function calls must independently reach the owned lock before release",
    );
  }

  try {
    await fixture.renewAtBoundary();
    await fixture.assertOwnershipCheckpoint();
    const oldAttestation = fixture.originalAttestationSql;
    assert.equal(oldAttestation, legacyInstallerAttestationSql());
    const installation = async () =>
      z
        .strictObject({
          row_hash: z.string().length(32),
          xmin: z.string(),
          installed_by: z.string(),
        })
        .parse(
          (
            await observer.query<Record<string, unknown>>({
              text: "SELECT md5(row_to_json(i)::text) AS row_hash,xmin::text,installed_by::text FROM pqe_control.operation_function_installations i WHERE version=$1 AND digest=$2",
              values: [controlOperationV8Version, controlOperationV8Digest],
            })
          ).rows[0],
        );
    const installationBefore = await installation();
    const unusedRole = `pqe_v6_missing_${randomUUID().replaceAll("-", "")}`;
    assert.equal(
      (
        await observer.query<Record<string, unknown>>({
          text: "SELECT count(*)::integer AS count FROM pg_roles WHERE rolname=$1",
          values: [unusedRole],
        })
      ).rows[0]?.count,
      0,
    );
    const attestationValues = [
      controlOperationV8Version,
      controlOperationV8Digest,
      JSON.stringify(controlOperationV8Definitions),
    ];
    await lockOwner.query("BEGIN");
    lockHeld = true;
    try {
      const changed = await lockOwner.query<Record<string, unknown>>({
        text: "UPDATE pqe_control.operation_function_installations SET installed_by=$3::name WHERE version=$1 AND digest=$2 AND installed_by=$4::name",
        values: [
          controlOperationV8Version,
          controlOperationV8Digest,
          unusedRole,
          installationBefore.installed_by,
        ],
      });
      assert.equal(changed.rowCount, 1);
      await lockOwner.query("SET LOCAL ROLE pqe_control_writer_1");
      assert.deepEqual(
        (
          await lockOwner.query<Record<string, unknown>>({
            text: oldAttestation,
            values: attestationValues,
          })
        ).rows,
        [{ qualified: true }],
      );
      assert.deepEqual(
        (
          await lockOwner.query<Record<string, unknown>>({
            text: controlOperationV8AttestationSql,
            values: attestationValues,
          })
        ).rows,
        [{ qualified: false }],
      );
    } finally {
      await releaseOwnerLock();
    }
    assert.deepEqual(
      await installation(),
      installationBefore,
      "Rollback restores the installation row bytes/hash and xmin",
    );
    await lockOwner.query("BEGIN");
    lockHeld = true;
    try {
      await lockOwner.query("SET LOCAL ROLE pqe_control_writer_1");
      assert.deepEqual(
        (
          await lockOwner.query<Record<string, unknown>>({
            text: controlOperationV8AttestationSql,
            values: attestationValues,
          })
        ).rows,
        [{ qualified: true }],
      );
    } finally {
      await releaseOwnerLock();
    }
    assert.deepEqual(await installation(), installationBefore);
    const existingInstaller = z
      .strictObject({
        role_oid: z.number().int().positive(),
        owner_oid: z.number().int().positive(),
      })
      .parse(
        (
          await observer.query<Record<string, unknown>>({
            text: "SELECT r.oid::integer AS role_oid,(SELECT nspowner::integer FROM pg_namespace WHERE nspname='pqe_control') AS owner_oid FROM pg_roles r WHERE r.rolname='pqe_pro_reader'",
          })
        ).rows[0],
      );
    assert.notEqual(existingInstaller.role_oid, existingInstaller.owner_oid);
    const beforeExistingInstaller = await installation();
    await lockOwner.query("BEGIN");
    lockHeld = true;
    try {
      const changed = await lockOwner.query<Record<string, unknown>>({
        text: "UPDATE pqe_control.operation_function_installations SET installed_by='pqe_pro_reader'::name WHERE version=$1 AND digest=$2 AND installed_by=$3::name",
        values: [
          controlOperationV8Version,
          controlOperationV8Digest,
          beforeExistingInstaller.installed_by,
        ],
      });
      assert.equal(changed.rowCount, 1);
      await lockOwner.query("SET LOCAL ROLE pqe_control_writer_1");
      assert.deepEqual(
        (
          await lockOwner.query<Record<string, unknown>>({
            text: oldAttestation,
            values: attestationValues,
          })
        ).rows,
        [{ qualified: false }],
      );
      assert.deepEqual(
        (
          await lockOwner.query<Record<string, unknown>>({
            text: controlOperationV8AttestationSql,
            values: attestationValues,
          })
        ).rows,
        [{ qualified: false }],
      );
    } finally {
      await releaseOwnerLock();
    }
    assert.deepEqual(
      await installation(),
      beforeExistingInstaller,
      "Wrong existing installer negative restores row/hash/xmin by rollback",
    );
    await lockOwner.query("BEGIN");
    lockHeld = true;
    try {
      await lockOwner.query("SET LOCAL ROLE pqe_control_writer_1");
      assert.deepEqual(
        (
          await lockOwner.query<Record<string, unknown>>({
            text: controlOperationV8AttestationSql,
            values: attestationValues,
          })
        ).rows,
        [{ qualified: true }],
      );
    } finally {
      await releaseOwnerLock();
    }
    assert.deepEqual(await installation(), beforeExistingInstaller);
    phaseEvidence.push({
      phase: "wrong-existing-installer-attestation",
      existingRoleDifferentOwner: true,
      originalRejected: true,
      currentRejected: true,
      positiveWriterAccepted: true,
      originalInstallation: beforeExistingInstaller,
      restoredInstallation: await installation(),
    });
    t.diagnostic(
      "actual SQL attestation: existing different installer rejected by old/current, rollback preserves row/hash/xmin and restores current positive",
    );
    phaseEvidence.push({
      phase: "NULL-installer-attestation",
      originalAccepted: true,
      currentRejected: true,
      positiveWriterAccepted: true,
      originalInstallation: installationBefore,
      restoredInstallation: await installation(),
    });
    t.diagnostic(
      "actual SQL attestation pair: old NULL-installer negative accepted; current guard rejects; original row/hash/xmin restored; writer-role positive passed",
    );
    const aclRows: unknown = (
      await observer.query<Record<string, unknown>>({
        text: `WITH expected AS (SELECT * FROM jsonb_to_recordset($1::jsonb) AS e(signature text))
        SELECT e.signature,p.provolatile AS volatility,NOT p.prosecdef AS invoker,p.proparallel AS parallel,l.lanname AS language,
          has_function_privilege('pqe_control_writer',p.oid,'EXECUTE') AS writer_execute,
          EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname='pqe_pro_reader' AND has_function_privilege(r.oid,p.oid,'EXECUTE')) AS reader_execute,
          EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN ('pqe_provider_writer','pqe_provider_writer_1','pqe_provider_writer_2') AND has_function_privilege(r.oid,p.oid,'EXECUTE')) AS provider_execute,
          EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS public_execute,
          has_table_privilege($2,'pqe_control.operation_function_installations','INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS ledger_write
        FROM expected e JOIN pg_proc p ON p.oid=to_regprocedure(e.signature) JOIN pg_language l ON l.oid=p.prolang ORDER BY e.signature`,
        values: [
          JSON.stringify(controlOperationV8Definitions.map(({ signature }) => ({ signature }))),
          fixture.config.user,
        ],
      })
    ).rows;
    z.array(
      z.strictObject({
        signature: z.string(),
        volatility: z.literal("v"),
        invoker: z.literal(true),
        parallel: z.literal("u"),
        language: z.literal("plpgsql"),
        writer_execute: z.literal(true),
        reader_execute: z.literal(false),
        provider_execute: z.literal(false),
        public_execute: z.literal(false),
        ledger_write: z.literal(false),
      }),
    )
      .length(5)
      .parse(aclRows);
    t.diagnostic(
      "real catalog/Store startup attestation:5 exact VOLATILE invoker functions; reader/provider/PUBLIC denied and installation ledger readonly",
    );
    await fixture.renewAtBoundary();
    const baseline = await counts();
    for (let index = 0; index < 5; index++) {
      await begin("v6.native.cap");
    }
    await generationLock();
    const originals = [begin("v6.native.cap"), begin("v6.native.cap")];
    const joined = Promise.allSettled(originals);
    try {
      await blocked(2, "begin");
    } finally {
      await releaseOwnerLock();
    }
    const cap = await joined;
    assert.equal(cap.filter((entry) => entry.status === "fulfilled").length, 1);
    const capRejection = cap.find((entry) => entry.status === "rejected");
    assert.ok(capRejection?.status === "rejected");
    rejected("OVERLOADED", "OPERATION_INTENT_BUDGET_EXHAUSTED")(capRejection.reason);
    const afterCap = await counts();
    assert.equal(afterCap.operations - baseline.operations, 6);
    assert.equal(afterCap.operation_count - baseline.operation_count, 6);
    assert.equal(afterCap.outcomes - baseline.outcomes, 6);
    for (const receipt of created) {
      await settle(receipt);
    }
    phaseEvidence.push({
      phase: "metadata-only-cap",
      before: baseline,
      after: afterCap,
      fulfilled: 1,
      rejected: 1,
    });
    t.diagnostic(
      "metadata-only/no physical dispatch:5+2 fresh-snapshot cap and no seventh outcome passed",
    );

    await fixture.renewAtBoundary();
    await generationLock();
    const replayId = randomUUID();
    const operationId = randomUUID();
    const beforeReplay = await counts();
    const replayOriginals = [
      begin("v6.native.replay", replayId, operationId),
      begin("v6.native.replay", replayId, operationId),
    ];
    const replayJoined = Promise.allSettled(replayOriginals);
    try {
      await blocked(2, "begin");
    } finally {
      await releaseOwnerLock();
    }
    const replayResults = await replayJoined;
    assert.ok(replayResults.every((entry) => entry.status === "fulfilled"));
    const replayReceipt = operationReceiptSchema.parse(
      await store.outcome(
        replayId,
        commandHash("begin", { generation, operationId, sourceId: "v6.native.replay" }),
      ),
    );
    const afterReplay = await counts();
    assert.equal(afterReplay.operations - beforeReplay.operations, 1);
    assert.equal(afterReplay.operation_count - beforeReplay.operation_count, 1);
    assert.equal(afterReplay.outcomes - beforeReplay.outcomes, 1);
    for (const entry of replayResults) {
      assert.ok(entry.status === "fulfilled");
      assert.deepEqual(entry.value.receipt, replayReceipt);
    }
    await settle(replayReceipt);
    phaseEvidence.push({ phase: "metadata-only-replay", before: beforeReplay, after: afterReplay });
    t.diagnostic(
      "metadata-only/no physical dispatch: same-command post-wait replay mutated exactly once",
    );

    await fixture.renewAtBoundary();
    const replacementHash = createHash("sha256").update(randomUUID()).digest("hex");
    const originalHash = createHash("sha256").update(credential).digest("hex");
    let credentialChanged = false;
    const authCommand = randomUUID();
    const authBody = { generation, operationId: randomUUID(), sourceId: "v6.native.auth" };
    const beforeAuth = await counts();
    await generationLock();
    const authOriginal = dispatch({ kind: "begin", commandId: authCommand, body: authBody });
    const authRejected = own(assert.rejects(authOriginal, rejected("GENERATION_FENCED")));
    try {
      await blocked(1, "begin");
      const changed = await lockOwner.query<Record<string, unknown>>({
        text: "UPDATE pqe_control.generations SET token_hash=$2 WHERE id=$1 AND token_hash=$3",
        values: [generation, replacementHash, originalHash],
      });
      assert.equal(changed.rowCount, 1);
      credentialChanged = true;
      await lockOwner.query("COMMIT");
      lockHeld = false;
      await authRejected;
      assert.deepEqual(await counts(), beforeAuth);
      assert.equal(await store.outcome(authCommand, commandHash("begin", authBody)), null);
    } finally {
      await releaseOwnerLock();
      await authOriginal.catch(() => undefined);
      if (credentialChanged) {
        const restored = await lockOwner.query<Record<string, unknown>>({
          text: "UPDATE pqe_control.generations SET token_hash=$2 WHERE id=$1 AND token_hash=$3",
          values: [generation, originalHash, replacementHash],
        });
        assert.equal(restored.rowCount, 1);
      }
    }
    phaseEvidence.push({
      phase: "metadata-only-auth-after-wait",
      before: beforeAuth,
      after: await counts(),
      rejected: true,
    });
    t.diagnostic(
      "metadata-only/no physical dispatch: changed credential observed after generation-lock wait",
    );

    await fixture.renewAtBoundary();
    const beforeAtomic = await counts();
    const atomicId = randomUUID();
    const atomicBody = { generation, operationId: randomUUID(), sourceId: "v6.native.atomic" };
    await lockOwner.query("BEGIN");
    lockHeld = true;
    // SHARE allows helper SELECTs but blocks the outcome INSERT after the earlier mutations.
    await lockOwner.query("LOCK TABLE pqe_control.outcomes IN SHARE MODE");
    const atomicOriginal = dispatch({ kind: "begin", commandId: atomicId, body: atomicBody });
    const atomicRejected = own(assert.rejects(atomicOriginal, confirmedPgAbort));
    try {
      await blocked(1, "begin", true);
      await atomicRejected;
    } finally {
      await releaseOwnerLock();
      await atomicOriginal.catch(() => undefined);
    }
    assert.equal(
      store.healthy,
      true,
      "A genuine finite abort plus completed rollback retains this Store",
    );
    assert.deepEqual(await counts(), beforeAtomic);
    assert.equal(await store.outcome(atomicId, commandHash("begin", atomicBody)), null);
    const atomicAbsent = await observer.query<Record<string, unknown>>({
      text: "SELECT count(*)::integer AS count FROM pqe_control.operations WHERE generation=$1 AND operation_id=$2",
      values: [generation, atomicBody.operationId],
    });
    assert.equal(atomicAbsent.rows[0]?.count, 0);
    phaseEvidence.push({
      phase: "post-write-outcome-abort",
      before: beforeAtomic,
      after: await counts(),
      storeHealthy: store.healthy,
      noOutcome: true,
      noOperation: true,
    });
    t.diagnostic(
      "real function post-write outcome lock abort: operation/counter/outcome all rolled back; no test DDL",
    );

    await fixture.renewAtBoundary();
    const physical = await begin("v6.native.real-source");
    source = await fixture.acquireMetadataAfterIntent(physical.receipt);
    const identity = await verifiedSource(source);
    assert.equal(
      await fixture.probe.verify(identity),
      false,
      "The actual identity is not absent while its owned metadata backend is alive",
    );
    await generationLock();
    const acquiredId = randomUUID();
    const acquiredBody = { receipt: physical.receipt, identity };
    const acquiredOriginal = dispatch({
      kind: "acquired",
      commandId: acquiredId,
      body: acquiredBody,
    });
    const acquiredRejected = own(assert.rejects(acquiredOriginal, confirmedPgAbort));
    try {
      await blocked(1, "acquired");
      await acquiredRejected;
    } finally {
      await releaseOwnerLock();
      await acquiredOriginal.catch(() => undefined);
    }
    assert.equal(store.healthy, true);
    assert.equal(await store.outcome(acquiredId, commandHash("acquired", acquiredBody)), null);
    await settle(physical.receipt, identity, "debt");
    const retained = (
      await observer.query<Record<string, unknown>>({
        text: "SELECT phase,resource_identity,unknown_remote_outcomes FROM pqe_control.operations WHERE generation=$1 AND operation_id=$2",
        values: [generation, physical.receipt.operationId],
      })
    ).rows[0];
    assert.equal(retained?.phase, "debt");
    assert.ok(retained);
    assert.deepEqual(retained.resource_identity, identity);
    assert.equal(retained.unknown_remote_outcomes, 0);
    await source.close();
    source = undefined;
    assert.equal(
      await fixture.probe.verify(identity),
      true,
      "Only the actual probe proves the original backend absent",
    );
    await settle(physical.receipt, identity);
    phaseEvidence.push({
      phase: "known-identity-after-confirmed-abort",
      identity,
      retainedDebt: true,
      positiveAbsence: true,
      storeHealthy: store.healthy,
    });
    t.diagnostic(
      "real owned metadata backend: acquired ACK finite abort kept Store healthy; debt retained exact identity before positive absence",
    );

    await fixture.renewAtBoundary();
    const server = new ControlServer(fixture.service, systemClock, fixture.tls);
    let relay: Awaited<ReturnType<typeof controlV6NativeRelay>> | undefined;
    let authority: AuthorityClient | undefined;
    let wireFailure: unknown;
    let wireFailed = false;
    const cleanupErrors: unknown[] = [];
    try {
      await server.listen("127.0.0.1", 0);
      const address = server.server.address();
      assert.ok(address && typeof address === "object");
      relay = await controlV6NativeRelay({
        origin: `https://127.0.0.1:${address.port}`,
        ca: fixture.tls.ca,
        tls: fixture.tls,
      });
      assert.equal(relay.address, "127.0.0.1");
      authority = new AuthorityClient({
        endpoint: `https://127.0.0.1:${relay.port}`,
        ca: fixture.tls.ca,
        servername: "localhost",
        credential,
        binding,
        clock: systemClock,
      });
      await authority.verify();
      const beforeWire = relay.snapshot();
      relay.dropNext("begin");
      const wireContext = callContext({
        requestId: "v6-native-wire",
        operationId: `v6-native-wire:${randomUUID()}`,
        tenantId: "native-control-proof",
        kind: "authorization",
        clock: systemClock,
        signal: new AbortController().signal,
        deadlineAtMs: systemClock.now() + 200,
      });
      const wireReceipt = await authority.begin(wireContext, "v6.native.wire");
      wireContext.throwIfExpired();
      created.push(wireReceipt);
      source = await fixture.acquireMetadataAfterIntent(wireReceipt);
      const wireIdentity = await verifiedSource(source);
      relay.dropNext("acquired");
      await authority.acquired(wireReceipt, wireIdentity);
      relay.dropNext("settle");
      await authority.settle(wireReceipt, {
        state: "debt",
        unknownRemoteOutcomes: 0,
        resourceIdentity: wireIdentity,
      });
      const afterWire = relay.snapshot();
      for (const kind of ["begin", "acquired", "settle"] as const) {
        assert.equal(afterWire.forwarded[kind] - beforeWire.forwarded[kind], 1);
        assert.equal(afterWire.lost[kind] - beforeWire.lost[kind], 1);
      }
      assert.equal(afterWire.forwarded.lookup - beforeWire.forwarded.lookup, 3);
      assert.deepEqual(afterWire.armed, []);
      assert.equal(authority.healthy(), true);
      phaseEvidence.push({
        phase: "actual-HTTPS-lost-ACK",
        before: beforeWire,
        after: afterWire,
        identity: wireIdentity,
      });
      const wireLedger = (
        await observer.query<Record<string, unknown>>({
          text: "SELECT phase,resource_identity FROM pqe_control.operations WHERE generation=$1 AND operation_id=$2",
          values: [generation, wireReceipt.operationId],
        })
      ).rows[0];
      assert.equal(wireLedger?.phase, "debt");
      assert.ok(wireLedger);
      assert.deepEqual(wireLedger.resource_identity, wireIdentity);
      await source.close();
      source = undefined;
      assert.equal(await fixture.probe.verify(wireIdentity), true);
      // First settle succeeded and released only the client's context; use a new command for proven final settlement.
      await settle(wireReceipt, wireIdentity);
    } catch (error) {
      wireFailure = error;
      wireFailed = true;
    } finally {
      if (source) {
        try {
          await source.close();
          source = undefined;
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      try {
        authority?.close();
      } catch (error) {
        cleanupErrors.push(error);
      }
      try {
        await relay?.close();
      } catch (error) {
        cleanupErrors.push(error);
      }
      try {
        if (server.server.listening) {
          await server.close();
        }
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (cleanupErrors.length > 0) {
      fixture.noteCleanupFailure("core_https_cleanup");
    }
    if (wireFailed || cleanupErrors.length > 0) {
      throw new AggregateError(
        wireFailed ? [wireFailure, ...cleanupErrors] : cleanupErrors,
        "NATIVE_V6_HTTPS_OPERATION_OR_CLEANUP_FAILED",
        { cause: wireFailure },
      );
    }
    t.diagnostic(
      "actual HTTPS lost ACKs: one begin/acquired/settle each,3 scoped lookups, no mutation replay or business SQL",
    );

    await fixture.renewAtBoundary();
    const legacy = await begin("v6.native.legacy-null");
    await settle(legacy.receipt);
    const legacyHash = commandHash("begin", legacy.body);
    const madeLegacy = await lockOwner.query<Record<string, unknown>>({
      text: "UPDATE pqe_control.outcomes SET scope_generation=NULL WHERE command_id=$1 AND scope_generation=$2 AND command_hash=$3",
      values: [legacy.commandId, generation, legacyHash],
    });
    assert.equal(
      madeLegacy.rowCount,
      1,
      "Only this new fixture row becomes a synthetic pre-v3 outcome",
    );
    const nullScope = await outcome(legacy.commandId);
    assert.equal(nullScope.scope_generation, null);
    await dispatch({ kind: "begin", commandId: legacy.commandId, body: legacy.body });
    assert.deepEqual(
      await outcome(legacy.commandId),
      nullScope,
      "Active replay cannot backfill scope or change xmin",
    );
    phaseEvidence.push(await runScopedControlV7Transition(fixture));
    await dispatch({ kind: "begin", commandId: legacy.commandId, body: legacy.body });
    assert.deepEqual(
      await outcome(legacy.commandId),
      nullScope,
      "Draining replay cannot backfill scope or change xmin",
    );
    await assert.rejects(
      dispatch({ kind: "begin", commandId: legacy.commandId, body: legacy.body }, "0".repeat(64)),
      rejected("GENERATION_FENCED"),
    );
    await assert.rejects(
      dispatch({
        kind: "begin",
        commandId: legacy.commandId,
        body: { ...legacy.body, operationId: randomUUID() },
      }),
      rejected("CONTROL_REJECTED", "IDEMPOTENCY_BODY_CONFLICT"),
    );
    assert.deepEqual(await outcome(legacy.commandId), nullScope);

    // These SQL-only negative cases prove canonical-function abort behavior without fencing the one Store.
    // Driver ownership/fencing on the same P0001 outcome is independently tested by root's actual-adapter suite.
    async function directReplay() {
      return await lockOwner.query<Record<string, unknown>>({
        ...controlOperationV8Queries.begin,
        values: [
          token.owner,
          token.epoch,
          generation,
          legacy.commandId,
          legacyHash,
          createHash("sha256").update(credential).digest("hex"),
          legacy.body.operationId,
          legacy.body.sourceId,
          JSON.stringify(legacy.receipt),
          null,
          6,
        ],
      });
    }
    const foreignScope = randomUUID();
    await lockOwner.query<Record<string, unknown>>({
      text: "UPDATE pqe_control.outcomes SET scope_generation=$2 WHERE command_id=$1 AND command_hash=$3 AND scope_generation IS NULL",
      values: [legacy.commandId, foreignScope, legacyHash],
    });
    const foreignBefore = await outcome(legacy.commandId);
    try {
      await assert.rejects(
        directReplay(),
        (error: unknown) => error instanceof DatabaseError && error.code === "P0001",
      );
      await lockOwner.query("ROLLBACK");
      assert.deepEqual(await outcome(legacy.commandId), foreignBefore);
    } finally {
      await lockOwner.query("ROLLBACK");
      const restored = await lockOwner.query<Record<string, unknown>>({
        text: "UPDATE pqe_control.outcomes SET scope_generation=NULL WHERE command_id=$1 AND scope_generation=$2 AND command_hash=$3",
        values: [legacy.commandId, foreignScope, legacyHash],
      });
      assert.equal(restored.rowCount, 1);
    }
    await lockOwner.query<Record<string, unknown>>({
      text: "UPDATE pqe_control.outcomes SET outcome=$2::jsonb WHERE command_id=$1 AND command_hash=$3",
      values: [legacy.commandId, JSON.stringify({ malformed: true }), legacyHash],
    });
    const malformedBefore = await outcome(legacy.commandId);
    try {
      await assert.rejects(
        directReplay(),
        (error: unknown) => error instanceof DatabaseError && error.code === "P0001",
      );
      await lockOwner.query("ROLLBACK");
      assert.deepEqual(await outcome(legacy.commandId), malformedBefore);
    } finally {
      await lockOwner.query("ROLLBACK");
      const restored = await lockOwner.query<Record<string, unknown>>({
        text: "UPDATE pqe_control.outcomes SET outcome=$2::jsonb WHERE command_id=$1 AND command_hash=$3 AND outcome=$4::jsonb AND scope_generation IS NULL",
        values: [
          legacy.commandId,
          JSON.stringify(legacy.receipt),
          legacyHash,
          JSON.stringify({ malformed: true }),
        ],
      });
      assert.equal(restored.rowCount, 1);
    }
    const restoredLegacy = await outcome(legacy.commandId);
    assert.equal(restoredLegacy.scope_generation, null);
    await dispatch({ kind: "begin", commandId: legacy.commandId, body: legacy.body });
    assert.deepEqual(await outcome(legacy.commandId), restoredLegacy);

    await fixture.assertOwnershipCheckpoint();
    const unresolved = (
      await observer.query<Record<string, unknown>>({
        text: "SELECT count(*)::integer AS count FROM pqe_control.operations WHERE generation=$1 AND phase<>'settled'",
        values: [generation],
      })
    ).rows[0]?.count;
    assert.equal(unresolved, 0);
    const receipt = await fixture.fenceAndRetireOwnGeneration();
    assert.equal(receipt.generation, generation);
    assert.equal(receipt.runtimeId, binding.runtimeId);
    assert.equal(receipt.containerId, binding.containerId);
    assert.equal(receipt.artifactHash, binding.artifactHash);
    assert.equal(receipt.action, "fenced");
    assert.equal(await fixture.fencer.verify(receipt), true);
    const retired = (
      await observer.query<Record<string, unknown>>({
        text: "SELECT state FROM pqe_control.generations WHERE id=$1",
        values: [generation],
      })
    ).rows[0]?.state;
    assert.equal(retired, "retired");
    await assert.rejects(
      dispatch({ kind: "begin", commandId: legacy.commandId, body: legacy.body }),
      rejected("GENERATION_FENCED"),
    );
    assert.deepEqual(await store.begin(token, legacy.commandId, legacy.body), legacy.receipt);
    assert.deepEqual(
      await outcome(legacy.commandId),
      restoredLegacy,
      "Privileged retired replay preserves original NULL scope/xmin",
    );
    await fixture.assertOwnershipCheckpoint();
    t.diagnostic(
      "owned synthetic legacyNULL scope: active/draining/direct-retired compatibility; invalid auth/hash/scope/value rejected without backfill",
    );
    phaseEvidence.push({
      phase: "owned-legacy-NULL-scope",
      originalNullScope: nullScope,
      restoredAfterOwnedNegatives: restoredLegacy,
      retiredReplayUnchanged: await outcome(legacy.commandId),
      authenticatedRetiredRejected: true,
    });
    return Object.freeze({
      scope:
        "Native control/function conformance; metadata-only source sessions; zero business SQL or fleet load",
      target: fixture.proof.target,
      generation,
      resourceBudget: fixture.proof,
      barriers: barrierEvidence,
      phases: phaseEvidence,
      physicalIdentities,
      retiredOwnGeneration: true,
      legacyReplay: { commandId: legacy.commandId, body: legacy.body, receipt: legacy.receipt },
      ownershipCheckpointsPassed: true,
      historyObservation: {
        scope: "boundary_audited_before_actors_and_after_close",
        inStageGlobalSqlSample: false,
        exactOwnedFileGuardsChecked: true,
        exactBudgetRowsAndXminChecked: true,
      },
    });
  } finally {
    try {
      await releaseOwnerLock();
    } catch {
      fixture.noteCleanupFailure("core_owner_rollback");
    }
    await Promise.allSettled([...ownedPromises]);
    if (source) {
      try {
        await source.close();
      } catch {
        fixture.noteCleanupFailure("core_source_close");
      }
    }
    // The guarded runner owns final failure audit/settlement/receipt/pool/probe/client teardown.
    // It must preserve the new generation as debt if positive cleanup or fencing is unavailable.
  }
}
