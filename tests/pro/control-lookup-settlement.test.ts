import {
  executeQualificationFile as execute,
  qualificationFencerTarget,
} from "../../scripts/qualification/docker-host.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { TLSSocket } from "node:tls";
import { Client } from "pg";
import { z } from "zod";
import { controlConfig, sourceConfig } from "./config.ts";
import { connectionConfig, guardProfile } from "./profiles.mjs";
import { referenceNodeImage } from "./artifact-fixture.ts";
import {
  PostgresCoordinationStore,
  commandHash,
} from "../../src/execution/infrastructure/coordination/postgres-store.ts";
import { PostgresSettlementProbe } from "../../src/execution/infrastructure/coordination/postgres-settlement.ts";
import { DockerRuntimeFencer } from "../../src/execution/infrastructure/coordination/docker-fencer.ts";
import { FileFencingJournal } from "../../src/execution/infrastructure/coordination/fencing-journal.ts";
import { AuthorityError } from "../../src/execution/application/authority-error.ts";
import type {
  AuthorityToken,
  RuntimeBinding,
  RuntimeReceipt,
} from "../../src/execution/application/distributed-ports.ts";
import type { OperationReceipt } from "../../src/execution/application/generic-contracts.ts";
import {
  assertControlV6NativeRunner,
  acquireControlV6NativeGuards,
  captureControlV6SourceFreeze,
  checkControlV6SourceFreeze,
  controlV6NativeDirectory,
  controlV6NativeArtifactHash,
  prepareControlV6PrivateDirectory,
  controlV6LedgerRelations,
  controlV6RelationFingerprint,
  assembleControlV6LedgerFingerprint,
  saveControlV6RetiredState,
} from "./control-v6-native-guards.ts";
import { fingerprintOwnedRows } from "./control-v6-row-fingerprint.mjs";
import { checkNativeReadBoundary } from "./native-read-boundary.ts";
import {
  fingerprintQuiescenceGuard,
  bootstrapFailureFacts,
} from "./control-v6-bootstrap-state.mjs";
import { withNativeAuditReaders, type NativeAuditReaders } from "./native-audit-readers.ts";
import { nativeAuditQuiescence } from "./native-audit-quiescence.ts";
import { observeNativeReadSet } from "./native-read-set.ts";
import { assertNativeAuditReaderConformance } from "./native-audit-reader-conformance.ts";

const artifactHash = controlV6NativeArtifactHash;
const locksSchema = z
  .array(
    z.strictObject({
      pid: z.number().int().positive(),
      blockers: z.array(z.number().int().positive()),
      mutation: z.boolean(),
      lookup: z.boolean(),
    }),
  )
  .max(2);
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

void test(
  "native lookup v2 waits in-flight command commit and checks credentials and state after generation lock",
  { timeout: 180000 },
  async (t) => {
    const caseStartedAt = performance.now();
    const maximumDiagnosticElapsedMs = 86400000;
    const maximumDiagnosticCalls = 1000000;
    let diagnosticSaturated = false;
    const stages: {
      stage:
        | "case_started"
        | "runner_verified"
        | "source_freeze_captured"
        | "guards_acquired"
        | "baseline_history_started"
        | "baseline_history_completed"
        | "preparation_audits_completed"
        | "store_verified"
        | "runtime_planned"
        | "generation_bound"
        | "core_started"
        | "commit_proof_completed"
        | "credential_proof_completed"
        | "drain_proof_completed"
        | "cleanup_started"
        | "runtime_fenced"
        | "generation_retirement_started"
        | "generation_retired"
        | "clients_closed"
        | "final_audits_started"
        | "final_audits_completed"
        | "retired_receipt_saved"
        | "guards_released"
        | "outcome_ready";
      offsetMs: number;
      aborted: boolean;
    }[] = [];
    const emptyTiming = () => ({ calls: 0, elapsedMs: 0 });
    const awaitTimings = {
      sourceFreezeCapture: emptyTiming(),
      sourceFreezeCheck: emptyTiming(),
      guardAcquire: emptyTiming(),
      guardCheck: emptyTiming(),
      preparationFingerprintBoundary: emptyTiming(),
      cleanupFingerprintBoundary: emptyTiming(),
      preparationQuiescenceGuard: emptyTiming(),
      cleanupQuiescenceGuard: emptyTiming(),
      preparationCustodyCallback: emptyTiming(),
      cleanupCustodyCallback: emptyTiming(),
      baselineHistory: emptyTiming(),
      baselineBudgets: emptyTiming(),
      baselineProviderHistory: emptyTiming(),
      finalHistory: emptyTiming(),
      finalBudgets: emptyTiming(),
      finalProviderHistory: emptyTiming(),
      guardRelease: emptyTiming(),
    };

    function diagnosticElapsed(startedAt: number): number {
      const elapsedMs = performance.now() - startedAt;

      if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
        diagnosticSaturated = true;
        return 0;
      }

      if (elapsedMs > maximumDiagnosticElapsedMs) {
        diagnosticSaturated = true;
      }

      return Math.min(elapsedMs, maximumDiagnosticElapsedMs);
    }

    function markStage(stage: (typeof stages)[number]["stage"]): void {
      if (stages.length === 24) {
        diagnosticSaturated = true;
        return;
      }

      stages.push({ stage, offsetMs: diagnosticElapsed(caseStartedAt), aborted: t.signal.aborted });
    }

    async function timed<T>(name: keyof typeof awaitTimings, action: () => Promise<T>): Promise<T> {
      const startedAt = performance.now();

      try {
        return await action();
      } finally {
        const timing = awaitTimings[name];
        const elapsedMs = timing.elapsedMs + diagnosticElapsed(startedAt);

        if (timing.calls === maximumDiagnosticCalls || elapsedMs > maximumDiagnosticElapsedMs) {
          diagnosticSaturated = true;
        }

        timing.calls = Math.min(timing.calls + 1, maximumDiagnosticCalls);
        timing.elapsedMs = Math.min(elapsedMs, maximumDiagnosticElapsedMs);
      }
    }

    markStage("case_started");

    const runner = z
      .object({ target: z.enum(["pro-control-v6-native", "pro-control-lookup-settlement"]) })
      .parse(JSON.parse(await readFile(".runtime/resilience.lock", "utf8")));
    const suite =
      runner.target === "pro-control-v6-native" ? "control-v6-native" : "control-lookup-settlement";
    await assertControlV6NativeRunner(suite);
    markStage("runner_verified");

    const freeze = await timed("sourceFreezeCapture", () => captureControlV6SourceFreeze());

    markStage("source_freeze_captured");

    const runId = randomUUID();
    const guards = await timed("guardAcquire", () => acquireControlV6NativeGuards(runId, suite));

    markStage("guards_acquired");

    const directory = join(controlV6NativeDirectory, "runs", runId);
    await prepareControlV6PrivateDirectory(directory);
    const generation = randomUUID();
    const commands = {
      admit: randomUUID(),
      boot: randomUUID(),
      begin: randomUUID(),
      settle: randomUUID(),
      orphan: randomUUID(),
      retire: randomUUID(),
    };
    const ownedCommands = Object.values(commands);
    assert.equal(new Set(ownedCommands).size, ownedCommands.length);
    const credential = randomBytes(32).toString("hex");
    let store: PostgresCoordinationStore | undefined;
    let probe: PostgresSettlementProbe | undefined;
    let fencer: DockerRuntimeFencer | undefined;
    let owner: Client | undefined;
    let observer: Client | undefined;
    let sourceObserver: Client | undefined;
    let token: AuthorityToken | null = null;
    let binding: RuntimeBinding | undefined;
    let receipt: RuntimeReceipt | undefined;
    let admissionAttempted = false;
    let admitted = false;
    let retired = false;
    let locked = false;
    let completed = false;
    let historyUnchanged = false;
    let sourceAbsent = false;
    let guardsReleased = false;
    let baseline: unknown;
    let budgetBaseline: unknown;
    let providerBaseline: unknown;
    let auditIdentity: { readonly database: string; readonly id: string } | undefined;
    const sourceReceipts: OperationReceipt[] = [];
    const originals: Promise<unknown>[] = [];
    const evidence: unknown[] = [];
    let auditReaderConformance:
      Awaited<ReturnType<typeof assertNativeAuditReaderConformance>> | undefined;
    const cleanupFailures: string[] = [];
    const cleanupFailureDetails: {
      stage: string;
      code: string | null;
      disposition: string | null;
    }[] = [];
    function own<T>(promise: Promise<T>): Promise<T> {
      originals.push(promise);
      // The original remains observable by assertions and final cleanup while locks are polled.
      void promise.catch(() => undefined);
      return promise;
    }

    async function save(name: string, value: unknown) {
      const text = JSON.stringify(value, null, 2) + "\n";
      assert.ok(Buffer.byteLength(text) <= 2 * 1024 * 1024);
      const file = await open(join(directory, name), "wx", 0o600);
      try {
        await file.writeFile(text);
        await file.sync();
      } finally {
        await file.close();
      }
      const parent = await open(directory, "r");
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    }
    async function assertAuditOwner(client: Client) {
      assert.equal(client, owner, "LOOKUP_NATIVE_HISTORY_OWNER_CHANGED");
      assert.ok(auditIdentity, "LOOKUP_NATIVE_HISTORY_IDENTITY_MISSING");
      const stream: unknown = Reflect.get(client.connection, "stream");
      assert.ok(stream instanceof TLSSocket && stream.authorized);
      assert.deepEqual(
        (
          await client.query<Record<string, unknown>>(`SELECT current_database() AS database,
            current_user AS role,current_setting('server_version_num')::integer AS version,
            (SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS id,
            (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS tls`)
        ).rows[0],
        { ...auditIdentity, role: "pqe_pro_owner", version: 170011, tls: true },
        "LOOKUP_NATIVE_HISTORY_IDENTITY_CHANGED",
      );
    }
    function assertPreparationActive() {
      t.signal.throwIfAborted();
    }
    async function assertAuditQuiescent(
      client: Client,
      mode: "preparation" | "cleanup",
      readers?: NativeAuditReaders,
    ) {
      if (mode === "preparation") {
        assertPreparationActive();
      }

      const verifyOwnership = () =>
        checkNativeReadBoundary({
          signal: t.signal,
          purpose: mode,
          checkCustody: () =>
            timed(
              mode === "preparation" ? "preparationCustodyCallback" : "cleanupCustodyCallback",
              () => guards.checkCustody(),
            ),
        });
      await timed(
        mode === "preparation" ? "preparationQuiescenceGuard" : "cleanupQuiescenceGuard",
        async () => {
          if (readers) {
            await nativeAuditQuiescence(readers, client, verifyOwnership);
            return;
          }

          assert.equal(client, owner, "LOOKUP_NATIVE_HISTORY_OWNER_CHANGED");
          await fingerprintQuiescenceGuard(client, "control", verifyOwnership);
        },
      );

      if (mode === "preparation") {
        assertPreparationActive();
      }
    }
    async function captureAudits(client: Client, mode: "preparation" | "cleanup") {
      assert.ok(auditIdentity, "LOOKUP_NATIVE_HISTORY_IDENTITY_MISSING");
      return await withNativeAuditReaders({
        owner: client,
        expected: auditIdentity,
        verifyBoundary: () =>
          checkNativeReadBoundary({
            signal: t.signal,
            purpose: mode,
            checkCustody: () => guards.checkCustody(),
          }),
        work: async (readers) => {
          const boundary = (member: Client) => () =>
            timed(
              mode === "preparation"
                ? "preparationFingerprintBoundary"
                : "cleanupFingerprintBoundary",
              () => assertAuditQuiescent(member, mode, readers),
            );
          const relation = (member: Client, name: (typeof controlV6LedgerRelations)[number]) =>
            controlV6RelationFingerprint(
              member,
              name,
              generation,
              ownedCommands,
              boundary(member),
              "quiescent",
            );
          const auxiliary = async () => {
            const values = [];
            for (const name of controlV6LedgerRelations) {
              if (name === "operations" || name === "outcomes") {
                continue;
              }
              values.push(await relation(readers.owner, name));
            }
            const sourceBudgets = await timed(
              mode === "preparation" ? "baselineBudgets" : "finalBudgets",
              () => budgets(readers.owner),
            );
            const provider = await timed(
              mode === "preparation" ? "baselineProviderHistory" : "finalProviderHistory",
              () => providerHistory(readers.owner, mode, readers),
            );
            return { values, sourceBudgets, provider };
          };
          const [small, operations, outcomes] = await observeNativeReadSet([
            auxiliary(),
            relation(readers.operations, "operations"),
            relation(readers.outcomes, "outcomes"),
          ]);
          const history = assembleControlV6LedgerFingerprint([
            ...small.values,
            operations,
            outcomes,
          ]);
          return { history, budgets: small.sourceBudgets, provider: small.provider };
        },
      });
    }
    async function budgets(client: Client) {
      return (
        await client.query<Record<string, unknown>>(
          "SELECT server_id::text,xmin::text,encode(sha256(convert_to(row_to_json(b)::text,'UTF8')),'hex') AS row_hash FROM pqe_control.budgets b ORDER BY server_id",
        )
      ).rows;
    }
    async function providerHistory(
      client: Client,
      mode: "preparation" | "cleanup",
      readers?: NativeAuditReaders,
    ) {
      const values = [];
      for (const relation of ["provider_identity", "provider_operations", "provider_generations"]) {
        values.push({
          relation,
          ...(await fingerprintOwnedRows(
            client,
            `pqe_control.${relation}`,
            {},
            () =>
              timed(
                mode === "preparation"
                  ? "preparationFingerprintBoundary"
                  : "cleanupFingerprintBoundary",
                () => assertAuditQuiescent(client, mode, readers),
              ),
            "quiescent",
          )),
        });
      }
      return values;
    }
    async function waitForChain(expected: number, ownerPid: number, chained: boolean) {
      assert.ok(observer);
      const deadline = performance.now() + 180;
      while (performance.now() < deadline) {
        assertPreparationActive();
        const rows = locksSchema.parse(
          (
            await observer.query<Record<string, unknown>>({
              text: `SELECT pid,pg_blocking_pids(pid) AS blockers,query LIKE '%operation_begin_v8%' AS mutation,
          query LIKE 'SELECT * FROM pqe_control.outcome_lookup_v2%' AS lookup
          FROM pg_stat_activity WHERE datname=current_database() AND usename=$1 AND backend_type='client backend'
          AND state='active' AND cardinality(pg_blocking_pids(pid))>0 ORDER BY pid`,
              values: ["pqe_control_writer_1"],
            })
          ).rows,
        );
        const mutation = rows.find((row) => row.mutation && row.blockers.includes(ownerPid));
        const lookup = rows.find(
          (row) => row.lookup && row.blockers.includes(chained ? (mutation?.pid ?? -1) : ownerPid),
        );
        if (rows.length === expected && (chained ? mutation && lookup : lookup)) {
          return rows;
        }
        await pause(1);
      }
      throw new Error("LOOKUP_GENERATION_LOCK_CHAIN_NOT_OBSERVED");
    }

    try {
      assertPreparationActive();
      const control = await guardProfile("control");
      auditIdentity = { database: control.database, id: control.id };
      const source = await sourceConfig("pg17", "data", generation);
      const config = await controlConfig();
      owner = new Client({
        ...(await connectionConfig("control", "pqe_pro_owner")),
        application_name: "pqe.lookup.native.owner",
        connectionTimeoutMillis: 1000,
        statement_timeout: 2000,
        query_timeout: 3000,
        options:
          "-c lock_timeout=500 -c idle_in_transaction_session_timeout=2000 -c transaction_timeout=10000",
      });
      observer = new Client({
        ...(await connectionConfig("control", "pqe_pro_owner")),
        application_name: "pqe.lookup.native.observer",
        connectionTimeoutMillis: 1000,
        statement_timeout: 1000,
        query_timeout: 1500,
        options: "-c default_transaction_read_only=on",
      });
      owner.on("error", () => {
        cleanupFailures.push("owner_transport_error");
      });
      observer.on("error", () => {
        cleanupFailures.push("observer_transport_error");
      });
      assertPreparationActive();
      await owner.connect();
      await assertAuditOwner(owner);
      assert.deepEqual(
        (
          await owner.query<Record<string, unknown>>(
            "SELECT pg_try_advisory_lock(1347503414,6) AS locked",
          )
        ).rows,
        [{ locked: true }],
        "LOOKUP_NATIVE_HISTORY_MUTEX_UNAVAILABLE",
      );
      assert.deepEqual(
        (
          await owner.query<Record<string, unknown>>(
            "SELECT count(*)::integer AS clients,count(*) FILTER(WHERE xact_start IS NOT NULL)::integer AS transactions FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()",
          )
        ).rows[0],
        { clients: 0, transactions: 0 },
      );
      const collisions = (
        await owner.query<Record<string, unknown>>({
          text: "SELECT (SELECT count(*)::integer FROM pqe_control.generations WHERE id=$1) AS generations,(SELECT count(*)::integer FROM pqe_control.outcomes WHERE command_id=ANY($2::uuid[])) AS commands",
          values: [generation, ownedCommands],
        })
      ).rows[0];
      assert.deepEqual(collisions, { generations: 0, commands: 0 });
      assertPreparationActive();
      await observeNativeReadSet([
        timed("guardCheck", () => guards.check()),
        timed("sourceFreezeCheck", () => checkControlV6SourceFreeze(freeze)),
      ]);
      assert.ok(auditIdentity);
      auditReaderConformance = await assertNativeAuditReaderConformance({
        owner,
        expected: auditIdentity,
        test: t,
        verifyBoundary: () =>
          checkNativeReadBoundary({
            signal: t.signal,
            purpose: "preparation",
            checkCustody: () => guards.checkCustody(),
          }),
      });
      markStage("baseline_history_started");

      const auditOwner = owner;

      const captured = await timed("baselineHistory", () =>
        captureAudits(auditOwner, "preparation"),
      );
      baseline = captured.history;
      budgetBaseline = captured.budgets;
      providerBaseline = captured.provider;
      markStage("baseline_history_completed");
      assert.ok(
        captured.budgets.some((budget) => budget.server_id === source.serverId),
        "LOOKUP_NATIVE_REQUIRES_QUALIFIED_SOURCE_BUDGET",
      );
      await observeNativeReadSet([
        (async () => {
          await assertAuditOwner(auditOwner);
          await assertAuditQuiescent(auditOwner, "preparation");
        })(),
        timed("sourceFreezeCheck", () => checkControlV6SourceFreeze(freeze)),
        timed("guardCheck", () => guards.check()),
      ]);
      markStage("preparation_audits_completed");
      assertPreparationActive();
      await observer.connect();
      probe = new PostgresSettlementProbe([source]);
      const key = randomBytes(32);
      const keyFile = await open(join(directory, "fencer-key"), "wx", 0o600);
      try {
        await keyFile.writeFile(key);
        await keyFile.sync();
      } finally {
        await keyFile.close();
      }

      fencer = new DockerRuntimeFencer(
        key,
        new Map([[artifactHash, referenceNodeImage]]),
        new FileFencingJournal(join(directory, "fencing"), key),
        qualificationFencerTarget(),
      );
      store = new PostgresCoordinationStore(config, fencer, probe);
      await store.verify();
      markStage("store_verified");
      assertPreparationActive();
      token = await store.elect(randomUUID());
      assert.ok(token);
      const runtimeId = await fencer.runtimeId();
      assertPreparationActive();
      const containerId = (
        await execute(
          "docker",
          [
            "create",
            "--pull",
            "never",
            "--label",
            "org.pqe.project=progressive-query-engine",
            "--label",
            "org.pqe.role=pro-worker",
            "--label",
            `org.pqe.generation=${generation}`,
            "--label",
            `org.pqe.artifact=${artifactHash}`,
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
            referenceNodeImage,
            "node",
            "-e",
            "setInterval(()=>{},1000)",
          ],
          { timeout: 15000 },
        )
      ).stdout.trim();
      assert.match(containerId, /^[a-f0-9]{64}$/u);
      binding = { generation, runtimeId, containerId, artifactHash };
      await save("planned-runtime.json", {
        binding,
        controlServerId: control.id,
        sourceServerId: source.serverId,
        fencingKeyOwner: "fixture_run",
        physicalSourceUnits: 13,
        existingOperationalReserve: 8,
        maximumControlConnections: 6,
        auditReaderConformance,
        businessCalls: 0,
      });
      markStage("runtime_planned");
      assertPreparationActive();
      admissionAttempted = true;
      await store.admit(token, commands.admit, {
        id: generation,
        runtimeId,
        containerId,
        artifactHash,
        tokenHash: sha(credential),
        allocations: [{ serverId: source.serverId, units: 13 }],
      });
      admitted = true;
      assertPreparationActive();
      await execute("docker", ["start", containerId], { timeout: 15000 });
      assertPreparationActive();
      await store.bindBoot(token, commands.boot, { ...binding, bootId: randomUUID() });
      assertPreparationActive();
      await Promise.all([
        store.authenticate(generation, credential),
        store.authenticate(generation, credential),
      ]);
      markStage("generation_bound");
      const ownerPid = z
        .number()
        .int()
        .positive()
        .parse(
          (await owner.query<Record<string, unknown>>("SELECT pg_backend_pid() AS pid")).rows[0]
            ?.pid,
        );
      const body = {
        generation,
        operationId: `v6.native.lookup:${runId}`,
        sourceId: "v6.native.lookup",
      };
      const hash = commandHash("begin", body);
      const lookup = { generation, commandId: commands.begin, hash, requiresActive: true };
      markStage("core_started");
      assertPreparationActive();
      await store.renew(token);
      assertPreparationActive();
      await owner.query("BEGIN");
      locked = true;
      assertPreparationActive();
      await owner.query({
        text: "INSERT INTO pqe_control.outcomes(command_id,command_hash,outcome,epoch,scope_generation) VALUES($1,$2,$3::jsonb,$4,$5)",
        values: [commands.begin, hash, JSON.stringify(body), token.epoch, generation],
      });
      assertPreparationActive();
      const mutation = own(
        store.begin(token, commands.begin, body).then((value) => {
          sourceReceipts.push(value);
          return value;
        }),
      );
      // Observe the mutation's unique-key wait after it owns the generation row.
      const mutationDeadline = performance.now() + 100;
      let mutationObserved = false;
      while (performance.now() < mutationDeadline) {
        assertPreparationActive();
        const blocked = (
          await observer.query<Record<string, unknown>>({
            text: "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE usename=$1 AND query LIKE '%operation_begin_v8%' AND $2=ANY(pg_blocking_pids(pid))",
            values: [config.user, ownerPid],
          })
        ).rows[0]?.count;
        if (blocked === 1) {
          mutationObserved = true;
          break;
        }
        await pause(1);
      }
      assert.equal(mutationObserved, true);
      assertPreparationActive();
      const recovering = own(store.scopedAuthenticatedOutcome(lookup, credential));
      const chain = await waitForChain(2, ownerPid, true);
      await owner.query("ROLLBACK");
      locked = false;
      const [committed, recovered] = await Promise.all([mutation, recovering]);
      assert.deepEqual(recovered, committed);
      assert.deepEqual(committed, body);
      await store.settle(token, commands.settle, committed, {
        state: "settled",
        unknownRemoteOutcomes: 0,
      });
      // Remove only a positively committed settlement from the never-dispatched cleanup owner.
      sourceReceipts.length = 0;
      evidence.push({
        phase: "uncommitted-outcome-serialization",
        chain,
        oneMutation: true,
        recoveredCommittedOutcome: true,
        businessCalls: 0,
      });
      markStage("commit_proof_completed");

      assertPreparationActive();
      await store.renew(token);
      assertPreparationActive();
      await owner.query("BEGIN");
      locked = true;
      assertPreparationActive();
      await owner.query({
        text: "UPDATE pqe_control.generations SET token_hash=$2 WHERE id=$1",
        values: [generation, sha("b".repeat(64))],
      });
      assertPreparationActive();
      const revoked = own(store.scopedAuthenticatedOutcome(lookup, credential));
      const revocationWait = await waitForChain(1, ownerPid, false);
      await owner.query("COMMIT");
      locked = false;
      await assert.rejects(
        revoked,
        (error) => error instanceof AuthorityError && error.code === "GENERATION_FENCED",
      );
      assertPreparationActive();
      assert.equal(
        (
          await owner.query({
            text: "UPDATE pqe_control.generations SET token_hash=$2 WHERE id=$1",
            values: [generation, sha(credential)],
          })
        ).rowCount,
        1,
      );
      evidence.push({
        phase: "credential-revoked-after-lock-wait",
        revocationWait,
        rejected: true,
      });
      markStage("credential_proof_completed");

      assertPreparationActive();
      await store.renew(token);
      assertPreparationActive();
      await owner.query("BEGIN");
      locked = true;
      assertPreparationActive();
      await owner.query({
        text: "UPDATE pqe_control.generations SET state='draining' WHERE id=$1",
        values: [generation],
      });
      assertPreparationActive();
      const draining = own(store.scopedAuthenticatedOutcome(lookup, credential));
      const stateWait = await waitForChain(1, ownerPid, false);
      await owner.query("COMMIT");
      locked = false;
      await assert.rejects(
        draining,
        (error) => error instanceof AuthorityError && error.code === "GENERATION_FENCED",
      );
      assert.deepEqual(
        await store.scopedAuthenticatedOutcome({ ...lookup, requiresActive: false }, credential),
        body,
      );
      evidence.push({
        phase: "drain-observed-after-lock-wait",
        stateWait,
        activeReadRejected: true,
        cleanupReadAllowed: true,
      });
      markStage("drain_proof_completed");
      assertPreparationActive();
      completed = true;
    } catch (error) {
      await save("primary-failure.json", {
        facts: bootstrapFailureFacts(error),
        code:
          error instanceof Error
            ? (/\b(?:CONTROL_V6|NATIVE_AUDIT|LOOKUP_NATIVE)_[A-Z0-9_]{1,128}\b/u.exec(
                error.message,
              )?.[0] ?? null)
            : null,
        stage: stages.at(-1)?.stage ?? "case_started",
        offsetMs: diagnosticElapsed(caseStartedAt),
        auditReaderConformance,
      }).catch(() => {
        cleanupFailures.push("primary_failure_record_unconfirmed");
      });
      throw error;
    } finally {
      markStage("cleanup_started");
      if (locked) {
        assert.ok(owner);
        await owner.query("ROLLBACK");
      }
      await Promise.allSettled(originals);
      if (admitted && store?.healthy && token) {
        let cleanupStage = "authority_renew";
        try {
          await store.renew(token);
          cleanupStage = "unsettled_metadata_settle";
          for (const value of sourceReceipts) {
            await store.settle(token, randomUUID(), value, {
              state: "settled",
              unknownRemoteOutcomes: 0,
            });
          }
          assert.ok(binding && fencer);
          cleanupStage = "runtime_fence";
          receipt = await fencer.fence(binding);
          assert.equal(await fencer.verify(receipt), true);
          markStage("runtime_fenced");
          cleanupStage = "source_absence";
          sourceObserver = new Client({
            ...(await connectionConfig("pg17", "pqe_pro_owner")),
            connectionTimeoutMillis: 1000,
            statement_timeout: 1000,
            query_timeout: 1500,
            options: "-c default_transaction_read_only=on",
          });
          sourceObserver.on("error", () => {
            cleanupFailures.push("source_observer_transport_error");
          });
          await sourceObserver.connect();
          assert.deepEqual(
            (
              await sourceObserver.query<Record<string, unknown>>(
                "SELECT count(*)::integer AS clients,count(*) FILTER(WHERE xact_start IS NOT NULL)::integer AS transactions FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()",
              )
            ).rows[0],
            { clients: 0, transactions: 0 },
          );
          sourceAbsent = true;
          await sourceObserver.end();
          sourceObserver = undefined;
          cleanupStage = "orphan_transition";
          await store.transition(token, commands.orphan, generation, "orphan");
          cleanupStage = "generation_retirement";
          markStage("generation_retirement_started");
          await store.retire(token, commands.retire, receipt);
          retired = true;
          markStage("generation_retired");
        } catch (error) {
          cleanupFailures.push(`${cleanupStage}_unconfirmed`);
          cleanupFailureDetails.push({
            stage: cleanupStage,
            code: error instanceof AuthorityError ? error.code : null,
            disposition: error instanceof AuthorityError ? error.disposition : null,
          });
          // The runtime is always fenced even when an earlier metadata cleanup step fails.
          if (!receipt && binding && fencer) {
            try {
              receipt = await fencer.fence(binding);
            } catch {
              cleanupFailures.push("fallback_runtime_fence_unconfirmed");
            }
          }
        }
      } else if (binding && fencer) {
        try {
          receipt = await fencer.fence(binding);
        } catch {
          cleanupFailures.push("own_runtime_fence_unconfirmed");
        }
      }
      if (store && token) {
        try {
          await store.resign(token);
        } catch {
          cleanupFailures.push("authority_resign_unconfirmed");
        }
      }
      await store?.close();
      await probe?.close();
      await observer?.end();
      await sourceObserver?.end();
      markStage("clients_closed");
      if (owner) {
        const auditOwner = owner;

        try {
          markStage("final_audits_started");
          await observeNativeReadSet([
            timed("guardCheck", () => guards.check()),
            timed("sourceFreezeCheck", () => checkControlV6SourceFreeze(freeze)),
            assertAuditOwner(auditOwner),
          ]);
          const captured = await timed("finalHistory", () => captureAudits(auditOwner, "cleanup"));
          assert.deepEqual(captured.history, baseline);
          assert.deepEqual(captured.budgets, budgetBaseline);
          assert.deepEqual(captured.provider, providerBaseline);
          assert.deepEqual(
            (
              await owner.query<Record<string, unknown>>(
                "SELECT count(*)::integer AS clients,count(*) FILTER(WHERE xact_start IS NOT NULL)::integer AS transactions FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()",
              )
            ).rows[0],
            { clients: 0, transactions: 0 },
          );
          await observeNativeReadSet([
            (async () => {
              await assertAuditOwner(auditOwner);
              await assertAuditQuiescent(auditOwner, "cleanup");
            })(),
            timed("sourceFreezeCheck", () => checkControlV6SourceFreeze(freeze)),
            timed("guardCheck", () => guards.check()),
          ]);
          historyUnchanged = true;
          markStage("final_audits_completed");
        } catch (error) {
          cleanupFailures.push("historical_state_or_final_clients_changed");
          await save("final-audit-failure.json", { facts: bootstrapFailureFacts(error) }).catch(
            () => {
              cleanupFailures.push("final_audit_failure_record_unconfirmed");
            },
          );
        }
        await owner.end();
      }
      const safe = retired && sourceAbsent && historyUnchanged && cleanupFailures.length === 0;
      if (safe && binding && fencer) {
        await timed("sourceFreezeCheck", () => checkControlV6SourceFreeze(freeze));
        await saveControlV6RetiredState("control-pg17", binding, fencer, runId, freeze);
        markStage("retired_receipt_saved");
        await save("guard-release-ready.json", {
          retired,
          sourceAbsent,
          historyUnchanged,
          evidence,
        });
        await timed("guardRelease", () => guards.release());
        guardsReleased = true;
        markStage("guards_released");
      }
      await guards.closeHandles();
      if (receipt && !retired) {
        await save("unretired-runtime-receipt.json", receipt);
      }
      markStage("outcome_ready");
      await save("outcome.json", {
        passed: completed && !t.signal.aborted && safe && guardsReleased,
        sourceSha256: freeze.sha256,
        generation,
        binding,
        admissionAttempted,
        admitted,
        retired,
        sourceAbsent,
        historyUnchanged,
        guardsReleased,
        cleanupFailures,
        cleanupFailureDetails,
        evidence,
        auditReaderConformance,
        businessCalls: 0,
        sourceDispatches: 0,
        oldReservationsReleased: false,
        diagnosticTiming: {
          version: 1,
          timeBasis: "monotonic_case_start_ms",
          nestedTimingsAreNotAdditive: true,
          fingerprintBoundariesIncludeInitialAndFinal: true,
          saturated: diagnosticSaturated,
          signalAborted: t.signal.aborted,
          stages,
          awaits: awaitTimings,
        },
      });
      t.diagnostic(
        JSON.stringify({
          runId,
          directory,
          completed,
          retired,
          sourceAbsent,
          historyUnchanged,
          guardsReleased,
          cleanupFailures,
        }),
      );
      assert.equal(
        safe && guardsReleased,
        true,
        "LOOKUP_NATIVE_CLEANUP_UNCONFIRMED_GUARDS_RETAINED",
      );
    }
  },
);
