import { controlFunctionAttestationSql } from "./function-attestation.ts";
import { createHash } from "node:crypto";
import { authorityEpochFenceInstallSql } from "./authority-epoch-fence.ts";
import { controlCommandLockCreateSql, controlCommandLockDefinition } from "./command-lock.ts";

interface FunctionDefinition {
  readonly name: string;
  readonly arguments: string;
  readonly argumentTypes: string;
  readonly returns: string;
  readonly body: string;
}

const contextBody = `
DECLARE
  v_owner uuid;
  v_epoch text;
  v_lease timestamptz;
  v_generation record;
  v_previous record;
BEGIN
  IF p_owner IS NULL OR p_generation IS NULL OR p_command_id IS NULL
    OR p_epoch IS NULL OR p_epoch !~ '^(0|[1-9][0-9]*)$'
    OR p_command_hash IS NULL OR p_command_hash !~ '^[a-f0-9]{64}$'
    OR (p_credential_hash IS NOT NULL AND p_credential_hash !~ '^[a-f0-9]{64}$')
    OR p_require_active IS NULL THEN
    RETURN QUERY SELECT 'CONTROL_ARGUMENT_REJECTED'::text,false,NULL::jsonb,NULL::text,0,NULL::uuid;
    RETURN;
  END IF;
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RETURN QUERY SELECT 'CONTROL_OPERATION_ISOLATION_UNSUPPORTED'::text,false,NULL::jsonb,NULL::text,0,NULL::uuid;
    RETURN;
  END IF;
  IF p_credential_hash IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pqe_control.generations AS g
    WHERE g.id=p_generation AND g.token_hash=p_credential_hash AND g.state NOT IN ('retired','fenced')
  ) THEN
    RETURN QUERY SELECT 'GENERATION_FENCED'::text,false,NULL::jsonb,NULL::text,0,NULL::uuid;
    RETURN;
  END IF;

  -- Lock statements and dependent reads are separate VOLATILE queries.
  SELECT a.owner,a.epoch::text,a.lease_until INTO v_owner,v_epoch,v_lease
  FROM pqe_control.authority AS a WHERE a.singleton FOR SHARE;
  IF NOT FOUND OR v_owner IS DISTINCT FROM p_owner OR v_epoch IS DISTINCT FROM p_epoch
    OR v_lease <= pg_catalog.clock_timestamp() THEN
    RETURN QUERY SELECT 'STALE_AUTHORITY_EPOCH'::text,false,NULL::jsonb,NULL::text,0,NULL::uuid;
    RETURN;
  END IF;
  PERFORM g.id FROM pqe_control.generations AS g WHERE g.id=p_generation FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'GENERATION_FENCED'::text,false,NULL::jsonb,NULL::text,0,NULL::uuid;
    RETURN;
  END IF;

  SELECT g.state,g.token_hash,g.operation_count,g.boot_id INTO v_generation
  FROM pqe_control.generations AS g WHERE g.id=p_generation;
  SELECT a.owner,a.epoch::text,a.lease_until INTO v_owner,v_epoch,v_lease
  FROM pqe_control.authority AS a WHERE a.singleton;
  IF v_owner IS DISTINCT FROM p_owner OR v_epoch IS DISTINCT FROM p_epoch
    OR v_lease <= pg_catalog.clock_timestamp() THEN
    RETURN QUERY SELECT 'STALE_AUTHORITY_EPOCH'::text,false,NULL::jsonb,NULL::text,0,NULL::uuid;
    RETURN;
  END IF;
  IF p_credential_hash IS NOT NULL AND (
    v_generation.token_hash IS DISTINCT FROM p_credential_hash OR v_generation.state IN ('retired','fenced')
  ) THEN
    RETURN QUERY SELECT 'GENERATION_FENCED'::text,false,NULL::jsonb,NULL::text,0,NULL::uuid;
    RETURN;
  END IF;
  SELECT o.command_hash,o.outcome,o.scope_generation INTO v_previous
  FROM pqe_control.outcomes AS o WHERE o.command_id=p_command_id;
  IF FOUND THEN
    IF v_previous.command_hash IS DISTINCT FROM p_command_hash THEN
      RETURN QUERY SELECT 'IDEMPOTENCY_BODY_CONFLICT'::text,false,NULL::jsonb,NULL::text,0,NULL::uuid;
    ELSE
      -- Legacy pre-v3 NULL scope is bound by the trusted body hash and exact wrapper outcome.
      -- A known foreign scope is never accepted, and no historical row is rewritten.
      IF v_previous.scope_generation IS NOT NULL
        AND v_previous.scope_generation IS DISTINCT FROM p_generation THEN
        RAISE EXCEPTION 'OPERATION_OUTCOME_SCOPE_INVALID';
      END IF;
      RETURN QUERY SELECT NULL::text,true,v_previous.outcome,v_generation.state,
        v_generation.operation_count,v_generation.boot_id;
    END IF;
    RETURN;
  END IF;
  IF v_generation.state IN ('retired','fenced') OR (p_require_active AND v_generation.state <> 'active') THEN
    RETURN QUERY SELECT 'GENERATION_FENCED'::text,false,NULL::jsonb,NULL::text,0,NULL::uuid;
    RETURN;
  END IF;

  PERFORM b.server_id FROM pqe_control.budgets AS b
  JOIN pqe_control.allocations AS a ON a.server_id=b.server_id
  WHERE a.generation=p_generation ORDER BY b.server_id FOR SHARE OF b;

  -- Read again after the last possible budget lock wait.
  SELECT g.state,g.token_hash,g.operation_count,g.boot_id INTO v_generation
  FROM pqe_control.generations AS g WHERE g.id=p_generation;
  SELECT a.owner,a.epoch::text,a.lease_until INTO v_owner,v_epoch,v_lease
  FROM pqe_control.authority AS a WHERE a.singleton;
  IF v_owner IS DISTINCT FROM p_owner OR v_epoch IS DISTINCT FROM p_epoch
    OR v_lease <= pg_catalog.clock_timestamp() THEN
    RETURN QUERY SELECT 'STALE_AUTHORITY_EPOCH'::text,false,NULL::jsonb,NULL::text,0,NULL::uuid;
    RETURN;
  END IF;
  IF (p_credential_hash IS NOT NULL AND v_generation.token_hash IS DISTINCT FROM p_credential_hash)
    OR v_generation.state IN ('retired','fenced') OR (p_require_active AND v_generation.state <> 'active') THEN
    RETURN QUERY SELECT 'GENERATION_FENCED'::text,false,NULL::jsonb,NULL::text,0,NULL::uuid;
    RETURN;
  END IF;
  RETURN QUERY SELECT NULL::text,false,NULL::jsonb,v_generation.state,
    v_generation.operation_count,v_generation.boot_id;
END;
`;

type OperationFunctionVersion = "v6" | "v7" | "v8";
type OperationKind = "begin" | "acquired" | "settle";

function contextInvocation(version: OperationFunctionVersion, kind: OperationKind): string {
  let contextArguments = `p_owner,p_epoch,p_generation,p_command_id,p_command_hash,p_credential_hash,${kind !== "settle"}`;

  if (version !== "v6") {
    contextArguments += `,p_operation_id,${kind === "begin"}`;
  }

  return `  SELECT * INTO STRICT v_context FROM pqe_control.operation_context_${version}(
    ${contextArguments});`;
}

function beginBody(version: OperationFunctionVersion): string {
  return `
DECLARE
  v_context record;
  v_expected jsonb;
  v_saved record;
  v_changed integer;
  v_count integer;
BEGIN
  IF p_operation_id IS NULL OR pg_catalog.octet_length(p_operation_id) NOT BETWEEN 1 AND 256
    OR p_source_id IS NULL OR pg_catalog.char_length(p_source_id) NOT BETWEEN 1 AND 128
    OR p_max_operations IS NULL OR p_max_operations NOT BETWEEN 1 AND 6
    OR (p_intent IS NOT NULL AND (pg_catalog.jsonb_typeof(p_intent) <> 'object'
      OR (p_intent ? 'serverId' AND p_intent ? 'providerId'))) THEN
    RETURN QUERY SELECT 'CONTROL_ARGUMENT_REJECTED'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
${contextInvocation(version, "begin")}
  IF v_context.error IS NOT NULL THEN
    RETURN QUERY SELECT v_context.error,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  IF p_expected IS NULL OR pg_catalog.jsonb_typeof(p_expected) <> 'object'
    OR pg_catalog.jsonb_typeof(p_expected->'generation') IS DISTINCT FROM 'string'
    OR p_expected IS DISTINCT FROM pg_catalog.jsonb_build_object('generation',p_expected->>'generation',
      'operationId',p_operation_id,'sourceId',p_source_id) THEN
    RETURN QUERY SELECT 'CONTROL_ARGUMENT_REJECTED'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  IF NOT pg_catalog.pg_input_is_valid(p_expected->>'generation','uuid') THEN
    RETURN QUERY SELECT 'CONTROL_ARGUMENT_REJECTED'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  IF (p_expected->>'generation')::uuid IS DISTINCT FROM p_generation THEN
    RETURN QUERY SELECT 'CONTROL_ARGUMENT_REJECTED'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  v_expected := p_expected;
  IF v_context.replayed THEN
    IF v_context.outcome IS DISTINCT FROM v_expected THEN
      RAISE EXCEPTION 'OPERATION_REPLAY_OUTCOME_INVALID';
    END IF;
    RETURN QUERY SELECT NULL::text,true,v_context.outcome,0,0;
    RETURN;
  END IF;
  IF v_context.boot_id IS NULL THEN
    RETURN QUERY SELECT 'WORKER_BOOT_NOT_BOUND'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  IF v_context.operation_count >= 1000000 THEN
    RETURN QUERY SELECT 'OPERATION_STORAGE_BUDGET_EXHAUSTED'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  SELECT pg_catalog.count(*)::integer INTO v_count FROM pqe_control.operations AS o
  WHERE o.generation=p_generation AND o.source_id=p_source_id AND o.phase <> 'settled';
  IF v_count >= p_max_operations THEN
    RETURN QUERY SELECT 'OPERATION_INTENT_BUDGET_EXHAUSTED'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM pqe_control.operations AS o
    WHERE o.generation=p_generation AND o.operation_id=p_operation_id) THEN
    RETURN QUERY SELECT 'OPERATION_INTENT_COUNTER_REJECTED'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;

  INSERT INTO pqe_control.operations(generation,operation_id,source_id,phase,created_epoch,resource_identity)
  VALUES(p_generation,p_operation_id,p_source_id,'acquiring',p_epoch::bigint,p_intent);
  GET DIAGNOSTICS v_changed = ROW_COUNT;
  IF v_changed <> 1 THEN RAISE EXCEPTION 'OPERATION_INTENT_COUNTER_REJECTED'; END IF;
  UPDATE pqe_control.generations AS g SET operation_count=g.operation_count+1
  WHERE g.id=p_generation RETURNING g.operation_count INTO v_count;
  GET DIAGNOSTICS v_changed = ROW_COUNT;
  IF v_changed <> 1 OR v_count IS DISTINCT FROM v_context.operation_count+1 THEN
    RAISE EXCEPTION 'OPERATION_INTENT_COUNTER_REJECTED';
  END IF;
  INSERT INTO pqe_control.outcomes AS saved(command_id,command_hash,outcome,epoch,scope_generation)
  VALUES(p_command_id,p_command_hash,v_expected,p_epoch::bigint,p_generation) RETURNING saved.command_id,saved.command_hash,saved.outcome,saved.scope_generation,saved.epoch INTO v_saved;
  GET DIAGNOSTICS v_changed = ROW_COUNT;
  IF v_changed <> 1 OR v_saved.outcome IS DISTINCT FROM v_expected
    OR v_saved.command_id IS DISTINCT FROM p_command_id
    OR v_saved.command_hash IS DISTINCT FROM p_command_hash
    OR v_saved.scope_generation IS DISTINCT FROM p_generation
    OR v_saved.epoch IS DISTINCT FROM p_epoch::bigint THEN
    RAISE EXCEPTION 'OPERATION_OUTCOME_REJECTED';
  END IF;
  RETURN QUERY SELECT NULL::text,false,v_saved.outcome,1,1;
END;
`;
}

const identityChecks = `
  IF p_identity IS NOT NULL THEN
    IF pg_catalog.jsonb_typeof(p_identity) <> 'object'
      OR (p_identity ? 'serverId' AND p_identity ? 'providerId') THEN
      RETURN QUERY SELECT 'CONTROL_ARGUMENT_REJECTED'::text,false,NULL::jsonb,0,0;
      RETURN;
    END IF;
    IF p_identity ? 'generation' AND p_identity->>'generation' IS DISTINCT FROM p_generation::text THEN
      RETURN QUERY SELECT 'FOREIGN_RESOURCE_GENERATION'::text,false,NULL::jsonb,0,0;
      RETURN;
    END IF;
    v_reference := coalesce(p_identity->>'serverId',p_identity->>'providerId');
    IF v_reference IS NOT NULL THEN
      IF NOT pg_catalog.pg_input_is_valid(v_reference,'uuid') THEN
        RETURN QUERY SELECT 'CONTROL_ARGUMENT_REJECTED'::text,false,NULL::jsonb,0,0;
        RETURN;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pqe_control.allocations AS a
        WHERE a.generation=p_generation AND a.server_id=v_reference::uuid) THEN
        RETURN QUERY SELECT 'RESOURCE_OUTSIDE_GENERATION_BUDGET'::text,false,NULL::jsonb,0,0;
        RETURN;
      END IF;
    END IF;
  END IF;
`;

function acquiredBody(version: OperationFunctionVersion): string {
  return `
DECLARE
  v_context record;
  v_expected jsonb := '{"committed":true}'::jsonb;
  v_saved record;
  v_changed integer;
  v_reference text;
BEGIN
  IF p_operation_id IS NULL OR pg_catalog.octet_length(p_operation_id) NOT BETWEEN 1 AND 256
    OR p_source_id IS NULL OR pg_catalog.char_length(p_source_id) NOT BETWEEN 1 AND 128
    OR p_identity IS NULL OR p_resource_hash IS NULL OR p_resource_hash !~ '^[a-f0-9]{64}$'
    OR p_expected IS DISTINCT FROM v_expected THEN
    RETURN QUERY SELECT 'CONTROL_ARGUMENT_REJECTED'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
${contextInvocation(version, "acquired")}
  IF v_context.error IS NOT NULL THEN
    RETURN QUERY SELECT v_context.error,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  IF v_context.replayed THEN
    IF v_context.outcome IS DISTINCT FROM v_expected THEN
      RAISE EXCEPTION 'OPERATION_REPLAY_OUTCOME_INVALID';
    END IF;
    RETURN QUERY SELECT NULL::text,true,v_context.outcome,0,0;
    RETURN;
  END IF;
${identityChecks}
  IF NOT EXISTS (SELECT 1 FROM pqe_control.operations AS o
    WHERE o.generation=p_generation AND o.operation_id=p_operation_id
      AND o.source_id=p_source_id AND o.phase='acquiring') THEN
    RETURN QUERY SELECT 'OPERATION_ACQUISITION_FENCED'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  UPDATE pqe_control.operations AS o SET phase='running',resource_identity=p_identity
  WHERE o.generation=p_generation AND o.operation_id=p_operation_id
    AND o.source_id=p_source_id AND o.phase='acquiring';
  GET DIAGNOSTICS v_changed = ROW_COUNT;
  IF v_changed <> 1 THEN RAISE EXCEPTION 'OPERATION_ACQUISITION_FENCED'; END IF;
  INSERT INTO pqe_control.resources(generation,resource_hash,identity)
  VALUES(p_generation,p_resource_hash,p_identity) ON CONFLICT DO NOTHING;
  INSERT INTO pqe_control.outcomes AS saved(command_id,command_hash,outcome,epoch,scope_generation)
  VALUES(p_command_id,p_command_hash,v_expected,p_epoch::bigint,p_generation) RETURNING saved.command_id,saved.command_hash,saved.outcome,saved.scope_generation,saved.epoch INTO v_saved;
  GET DIAGNOSTICS v_changed = ROW_COUNT;
  IF v_changed <> 1 OR v_saved.outcome IS DISTINCT FROM v_expected
    OR v_saved.command_id IS DISTINCT FROM p_command_id
    OR v_saved.command_hash IS DISTINCT FROM p_command_hash
    OR v_saved.scope_generation IS DISTINCT FROM p_generation
    OR v_saved.epoch IS DISTINCT FROM p_epoch::bigint THEN
    RAISE EXCEPTION 'OPERATION_OUTCOME_REJECTED';
  END IF;
  RETURN QUERY SELECT NULL::text,false,v_saved.outcome,1,1;
END;
`;
}

function settleBody(version: OperationFunctionVersion): string {
  return `
DECLARE
  v_context record;
  v_expected jsonb := '{"committed":true}'::jsonb;
  v_saved record;
  v_changed integer;
  v_reference text;
BEGIN
  IF p_operation_id IS NULL OR pg_catalog.octet_length(p_operation_id) NOT BETWEEN 1 AND 256
    OR p_source_id IS NULL OR pg_catalog.char_length(p_source_id) NOT BETWEEN 1 AND 128
    OR p_state IS NULL OR p_state NOT IN ('settled','debt')
    OR p_unknown IS NULL OR p_unknown NOT BETWEEN 0 AND 1
    OR p_expected IS DISTINCT FROM v_expected
    OR (p_identity IS NULL AND p_resource_hash IS NOT NULL)
    OR (p_identity IS NOT NULL AND (p_resource_hash IS NULL OR p_resource_hash !~ '^[a-f0-9]{64}$')) THEN
    RETURN QUERY SELECT 'CONTROL_ARGUMENT_REJECTED'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
${contextInvocation(version, "settle")}
  IF v_context.error IS NOT NULL THEN
    RETURN QUERY SELECT v_context.error,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  IF v_context.replayed THEN
    IF v_context.outcome IS DISTINCT FROM v_expected THEN
      RAISE EXCEPTION 'OPERATION_REPLAY_OUTCOME_INVALID';
    END IF;
    RETURN QUERY SELECT NULL::text,true,v_context.outcome,0,0;
    RETURN;
  END IF;
${identityChecks}
  IF p_identity IS NOT NULL AND EXISTS (SELECT 1 FROM pqe_control.operations AS o
    WHERE o.generation=p_generation AND o.operation_id=p_operation_id AND o.source_id=p_source_id
      AND o.resource_identity IS NOT NULL AND o.resource_identity <> p_identity) THEN
    RETURN QUERY SELECT 'RESOURCE_IDENTITY_CONFLICT'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pqe_control.operations AS o
    WHERE o.generation=p_generation AND o.operation_id=p_operation_id
      AND o.source_id=p_source_id AND o.phase <> 'settled') THEN
    RETURN QUERY SELECT 'OPERATION_SETTLEMENT_REJECTED'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  UPDATE pqe_control.operations AS o SET phase=p_state,unknown_remote_outcomes=p_unknown,
    resource_identity=coalesce(o.resource_identity,p_identity)
  WHERE o.generation=p_generation AND o.operation_id=p_operation_id
    AND o.source_id=p_source_id AND o.phase <> 'settled';
  GET DIAGNOSTICS v_changed = ROW_COUNT;
  IF v_changed <> 1 THEN RAISE EXCEPTION 'OPERATION_SETTLEMENT_REJECTED'; END IF;
  IF p_identity IS NOT NULL THEN
    INSERT INTO pqe_control.resources(generation,resource_hash,identity)
    VALUES(p_generation,p_resource_hash,p_identity) ON CONFLICT DO NOTHING;
  END IF;
  INSERT INTO pqe_control.outcomes AS saved(command_id,command_hash,outcome,epoch,scope_generation)
  VALUES(p_command_id,p_command_hash,v_expected,p_epoch::bigint,p_generation) RETURNING saved.command_id,saved.command_hash,saved.outcome,saved.scope_generation,saved.epoch INTO v_saved;
  GET DIAGNOSTICS v_changed = ROW_COUNT;
  IF v_changed <> 1 OR v_saved.outcome IS DISTINCT FROM v_expected
    OR v_saved.command_id IS DISTINCT FROM p_command_id
    OR v_saved.command_hash IS DISTINCT FROM p_command_hash
    OR v_saved.scope_generation IS DISTINCT FROM p_generation
    OR v_saved.epoch IS DISTINCT FROM p_epoch::bigint THEN
    RAISE EXCEPTION 'OPERATION_OUTCOME_REJECTED';
  END IF;
  RETURN QUERY SELECT NULL::text,false,v_saved.outcome,1,1;
END;
`;
}

const commonArguments = `p_owner uuid,p_epoch text,p_generation uuid,p_command_id uuid,
  p_command_hash text,p_credential_hash text,p_operation_id text,p_source_id text,p_expected jsonb`;
const commonTypes = "uuid,text,uuid,uuid,text,text,text,text,jsonb";
const resultColumns =
  "error text,replayed boolean,outcome jsonb,changed_count integer,outcome_count integer";
const definitions: readonly FunctionDefinition[] = Object.freeze([
  Object.freeze({
    name: "operation_context_v6",
    arguments:
      "p_owner uuid,p_epoch text,p_generation uuid,p_command_id uuid,p_command_hash text,p_credential_hash text,p_require_active boolean",
    argumentTypes: "uuid,text,uuid,uuid,text,text,boolean",
    returns:
      "error text,replayed boolean,outcome jsonb,generation_state text,operation_count integer,boot_id uuid",
    body: contextBody,
  }),
  Object.freeze({
    name: "operation_begin_v6",
    arguments: `${commonArguments},p_intent jsonb,p_max_operations integer`,
    argumentTypes: `${commonTypes},jsonb,integer`,
    returns: resultColumns,
    body: beginBody("v6"),
  }),
  Object.freeze({
    name: "operation_acquired_v6",
    arguments: `${commonArguments},p_identity jsonb,p_resource_hash text`,
    argumentTypes: `${commonTypes},jsonb,text`,
    returns: resultColumns,
    body: acquiredBody("v6"),
  }),
  Object.freeze({
    name: "operation_settle_v6",
    arguments: `${commonArguments},p_state text,p_unknown integer,p_identity jsonb,p_resource_hash text`,
    argumentTypes: `${commonTypes},text,integer,jsonb,text`,
    returns: resultColumns,
    body: settleBody("v6"),
  }),
]);

export const controlOperationV6Version = "pro-control-operation-functions-v6";
const ledgerDdl = `CREATE TABLE pqe_control.operation_function_installations(
  version text PRIMARY KEY,digest text NOT NULL CHECK(length(digest)=64),
  installed_by name NOT NULL DEFAULT current_user,installed_at timestamptz NOT NULL DEFAULT clock_timestamp());
REVOKE ALL ON pqe_control.operation_function_installations FROM PUBLIC;
GRANT SELECT ON pqe_control.operation_function_installations TO pqe_control_writer;`;
const functionDdl = definitions
  .map((definition) => {
    const signature = `pqe_control.${definition.name}(${definition.argumentTypes})`;
    return `CREATE FUNCTION pqe_control.${definition.name}(${definition.arguments})
RETURNS TABLE(${definition.returns})
LANGUAGE plpgsql VOLATILE SECURITY INVOKER PARALLEL UNSAFE
SET search_path TO pg_catalog, pqe_control, pg_temp
AS $pqe_operation_v6$${definition.body}$pqe_operation_v6$;
REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${signature} TO pqe_control_writer;`;
  })
  .join("\n\n");
const immutableDdl = `${ledgerDdl}\n\n${functionDdl}\n`;
export const controlOperationV6Digest: string = createHash("sha256")
  .update(immutableDdl)
  .digest("hex");
/** Returns DDL only. Installation always belongs to an explicit infrastructure owner. */
export const controlOperationV6InstallSql = `${immutableDdl}
INSERT INTO pqe_control.operation_function_installations(version,digest)
VALUES('${controlOperationV6Version}','${controlOperationV6Digest}');\n`;
export interface ControlOperationFunctionDefinition {
  readonly signature: string;
  readonly body: string;
  readonly result: string;
}
export const controlOperationV6Definitions: readonly ControlOperationFunctionDefinition[] =
  Object.freeze(
    definitions.map((definition) =>
      Object.freeze({
        signature: `pqe_control.${definition.name}(${definition.argumentTypes})`,
        body: definition.body,
        result: `TABLE(${definition.returns.split(",").join(", ")})`,
      }),
    ),
  );

/** One server query, no DDL and no private credential or function-body result. */
export const controlOperationV6AttestationSql = controlFunctionAttestationSql("operations_v6");

export const controlOperationV6Queries: Readonly<
  Record<"begin" | "acquired" | "settle", Readonly<{ name: string; text: string }>>
> = Object.freeze({
  begin: Object.freeze({
    name: "pqe_control_operation_begin_v6",
    text: "SELECT * FROM pqe_control.operation_begin_v6($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text,$6::text,$7::text,$8::text,$9::jsonb,$10::jsonb,$11::integer)",
  }),
  acquired: Object.freeze({
    name: "pqe_control_operation_acquired_v6",
    text: "SELECT * FROM pqe_control.operation_acquired_v6($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text,$6::text,$7::text,$8::text,$9::jsonb,$10::jsonb,$11::text)",
  }),
  settle: Object.freeze({
    name: "pqe_control_operation_settle_v6",
    text: "SELECT * FROM pqe_control.operation_settle_v6($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text,$6::text,$7::text,$8::text,$9::jsonb,$10::text,$11::integer,$12::jsonb,$13::text)",
  }),
});

const authorityFenceV7 = `
  SELECT a.owner,a.epoch::text,a.lease_until INTO v_owner,v_epoch,v_lease
  FROM pqe_control.authority AS a WHERE a.singleton;
  IF NOT FOUND OR v_owner IS DISTINCT FROM p_owner OR v_epoch IS DISTINCT FROM p_epoch
    OR v_lease <= pg_catalog.clock_timestamp() THEN
    RETURN QUERY SELECT 'STALE_AUTHORITY_EPOCH'::text,false,NULL::jsonb,NULL::text,0,NULL::uuid;
    RETURN;
  END IF;
`;

const refreshedContextV7 = `
  SELECT g.state,g.token_hash,g.operation_count,g.boot_id INTO v_generation
  FROM pqe_control.generations AS g WHERE g.id=p_generation;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'GENERATION_FENCED'::text,false,NULL::jsonb,NULL::text,0,NULL::uuid;
    RETURN;
  END IF;
${authorityFenceV7}
  IF p_credential_hash IS NOT NULL AND (
    v_generation.token_hash IS DISTINCT FROM p_credential_hash OR v_generation.state IN ('retired','fenced')
  ) THEN
    RETURN QUERY SELECT 'GENERATION_FENCED'::text,false,NULL::jsonb,NULL::text,0,NULL::uuid;
    RETURN;
  END IF;
`;

const activeGenerationV7 = `
  IF v_generation.state IN ('retired','fenced') OR (p_require_active AND v_generation.state <> 'active') THEN
    RETURN QUERY SELECT 'GENERATION_FENCED'::text,false,NULL::jsonb,NULL::text,0,NULL::uuid;
    RETURN;
  END IF;
`;

function scopedContextBody(version: "v7" | "v8"): string {
  const authorityLock = version === "v7" ? "SHARE" : "KEY SHARE";

  return `
DECLARE
  v_owner uuid;
  v_epoch text;
  v_lease timestamptz;
  v_generation record;
  v_previous record;
  v_locked boolean;
  v_operation_found boolean := false;
BEGIN
  IF p_owner IS NULL OR p_generation IS NULL OR p_command_id IS NULL
    OR p_epoch IS NULL OR p_epoch !~ '^(0|[1-9][0-9]*)$'
    OR p_command_hash IS NULL OR p_command_hash !~ '^[a-f0-9]{64}$'
    OR (p_credential_hash IS NOT NULL AND p_credential_hash !~ '^[a-f0-9]{64}$')
    OR p_require_active IS NULL OR p_begin IS NULL
    OR p_operation_id IS NULL OR pg_catalog.octet_length(p_operation_id) NOT BETWEEN 1 AND 256
    OR (p_begin AND NOT p_require_active) THEN
    RETURN QUERY SELECT 'CONTROL_ARGUMENT_REJECTED'::text,false,NULL::jsonb,NULL::text,0,NULL::uuid;
    RETURN;
  END IF;
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RETURN QUERY SELECT 'CONTROL_OPERATION_ISOLATION_UNSUPPORTED'::text,false,NULL::jsonb,NULL::text,0,NULL::uuid;
    RETURN;
  END IF;
  IF p_credential_hash IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pqe_control.generations AS g
    WHERE g.id=p_generation AND g.token_hash=p_credential_hash AND g.state NOT IN ('retired','fenced')
  ) THEN
    RETURN QUERY SELECT 'GENERATION_FENCED'::text,false,NULL::jsonb,NULL::text,0,NULL::uuid;
    RETURN;
  END IF;

  -- One canonical command mutex precedes every authority, generation and budget lock.
  SELECT l.locked INTO v_locked FROM pqe_control.command_lock_v1(p_command_id) AS l;
  IF v_locked IS DISTINCT FROM true THEN
    RETURN QUERY SELECT 'CONTROL_ARGUMENT_REJECTED'::text,false,NULL::jsonb,NULL::text,0,NULL::uuid;
    RETURN;
  END IF;

  PERFORM a.singleton FROM pqe_control.authority AS a WHERE a.singleton FOR ${authorityLock};
${authorityFenceV7}
  IF p_begin THEN
    PERFORM g.id FROM pqe_control.generations AS g WHERE g.id=p_generation FOR NO KEY UPDATE;
  ELSE
    PERFORM g.id FROM pqe_control.generations AS g WHERE g.id=p_generation FOR KEY SHARE;
  END IF;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'GENERATION_FENCED'::text,false,NULL::jsonb,NULL::text,0,NULL::uuid;
    RETURN;
  END IF;

  -- Separate VOLATILE queries read fresh facts after the command, authority and generation waits.
${refreshedContextV7}
  SELECT o.command_hash,o.outcome,o.scope_generation INTO v_previous
  FROM pqe_control.outcomes AS o WHERE o.command_id=p_command_id;
  IF FOUND THEN
    IF v_previous.command_hash IS DISTINCT FROM p_command_hash THEN
      RETURN QUERY SELECT 'IDEMPOTENCY_BODY_CONFLICT'::text,false,NULL::jsonb,NULL::text,0,NULL::uuid;
    ELSE
      -- Legacy pre-v3 NULL scope is bound by the trusted body hash and exact wrapper outcome.
      -- A known foreign scope is never accepted, and no historical row is rewritten.
      IF v_previous.scope_generation IS NOT NULL
        AND v_previous.scope_generation IS DISTINCT FROM p_generation THEN
        RAISE EXCEPTION 'OPERATION_OUTCOME_SCOPE_INVALID';
      END IF;
      RETURN QUERY SELECT NULL::text,true,v_previous.outcome,v_generation.state,
        v_generation.operation_count,v_generation.boot_id;
    END IF;
    RETURN;
  END IF;
${activeGenerationV7}

  PERFORM b.server_id FROM pqe_control.budgets AS b
  JOIN pqe_control.allocations AS a ON a.server_id=b.server_id
  WHERE a.generation=p_generation ORDER BY b.server_id FOR SHARE OF b;

  IF NOT p_begin THEN
    -- Lock the exact primary key before source, phase or identity-dependent reads.
    PERFORM o.operation_id FROM pqe_control.operations AS o
    WHERE o.generation=p_generation AND o.operation_id=p_operation_id FOR UPDATE;
    v_operation_found := FOUND;
  END IF;

  -- No replay or mutation follows a budget or operation wait without a fresh fence.
${refreshedContextV7}
${activeGenerationV7}
  IF NOT p_begin AND NOT v_operation_found THEN
    IF p_require_active THEN
      RETURN QUERY SELECT 'OPERATION_ACQUISITION_FENCED'::text,false,NULL::jsonb,NULL::text,0,NULL::uuid;
    ELSE
      RETURN QUERY SELECT 'OPERATION_SETTLEMENT_REJECTED'::text,false,NULL::jsonb,NULL::text,0,NULL::uuid;
    END IF;
    RETURN;
  END IF;

  RETURN QUERY SELECT NULL::text,false,NULL::jsonb,v_generation.state,
    v_generation.operation_count,v_generation.boot_id;
END;
`;
}

function scopedDefinitions(version: "v7" | "v8"): readonly FunctionDefinition[] {
  return Object.freeze([
    Object.freeze({
      name: `operation_context_${version}`,
      arguments:
        "p_owner uuid,p_epoch text,p_generation uuid,p_command_id uuid,p_command_hash text,p_credential_hash text,p_require_active boolean,p_operation_id text,p_begin boolean",
      argumentTypes: "uuid,text,uuid,uuid,text,text,boolean,text,boolean",
      returns:
        "error text,replayed boolean,outcome jsonb,generation_state text,operation_count integer,boot_id uuid",
      body: scopedContextBody(version),
    }),
    Object.freeze({
      name: `operation_begin_${version}`,
      arguments: `${commonArguments},p_intent jsonb,p_max_operations integer`,
      argumentTypes: `${commonTypes},jsonb,integer`,
      returns: resultColumns,
      body: beginBody(version),
    }),
    Object.freeze({
      name: `operation_acquired_${version}`,
      arguments: `${commonArguments},p_identity jsonb,p_resource_hash text`,
      argumentTypes: `${commonTypes},jsonb,text`,
      returns: resultColumns,
      body: acquiredBody(version),
    }),
    Object.freeze({
      name: `operation_settle_${version}`,
      arguments: `${commonArguments},p_state text,p_unknown integer,p_identity jsonb,p_resource_hash text`,
      argumentTypes: `${commonTypes},text,integer,jsonb,text`,
      returns: resultColumns,
      body: settleBody(version),
    }),
  ]);
}

const definitionsV7 = scopedDefinitions("v7");

export const controlOperationV7Version = "pro-control-operation-functions-v7";
const functionDdlV7 = definitionsV7
  .map((definition) => {
    const signature = `pqe_control.${definition.name}(${definition.argumentTypes})`;
    return `CREATE FUNCTION pqe_control.${definition.name}(${definition.arguments})
RETURNS TABLE(${definition.returns})
LANGUAGE plpgsql VOLATILE SECURITY INVOKER PARALLEL UNSAFE
SET search_path TO pg_catalog, pqe_control, pg_temp
AS $pqe_operation_v7$${definition.body}$pqe_operation_v7$;
REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${signature} TO pqe_control_writer;`;
  })
  .join("\n\n");

// The existing ledger is a prerequisite; the helper is created before its callers.
const immutableDdlV7 = `${controlCommandLockCreateSql}\n\n${functionDdlV7}\n`;
export const controlOperationV7Digest: string = createHash("sha256")
  .update(immutableDdlV7)
  .digest("hex");
/** Returns additive DDL only; existing V6 functions and installation rows remain untouched. */
export const controlOperationV7InstallSql = `${immutableDdlV7}
INSERT INTO pqe_control.operation_function_installations(version,digest)
VALUES('${controlOperationV7Version}','${controlOperationV7Digest}');\n`;

export const controlOperationV7Definitions: readonly ControlOperationFunctionDefinition[] =
  Object.freeze([
    ...definitionsV7.map((definition) =>
      Object.freeze({
        signature: `pqe_control.${definition.name}(${definition.argumentTypes})`,
        body: definition.body,
        result: `TABLE(${definition.returns.split(",").join(", ")})`,
      }),
    ),
    controlCommandLockDefinition,
  ]);

/** One server query covering the four V7 operation functions and shared command lock. */
export const controlOperationV7AttestationSql = controlFunctionAttestationSql("operations_v7");

export const controlOperationV7Queries: Readonly<
  Record<"begin" | "acquired" | "settle", Readonly<{ name: string; text: string }>>
> = Object.freeze({
  begin: Object.freeze({
    name: "pqe_control_operation_begin_v7",
    text: "SELECT * FROM pqe_control.operation_begin_v7($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text,$6::text,$7::text,$8::text,$9::jsonb,$10::jsonb,$11::integer)",
  }),
  acquired: Object.freeze({
    name: "pqe_control_operation_acquired_v7",
    text: "SELECT * FROM pqe_control.operation_acquired_v7($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text,$6::text,$7::text,$8::text,$9::jsonb,$10::jsonb,$11::text)",
  }),
  settle: Object.freeze({
    name: "pqe_control_operation_settle_v7",
    text: "SELECT * FROM pqe_control.operation_settle_v7($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text,$6::text,$7::text,$8::text,$9::jsonb,$10::text,$11::integer,$12::jsonb,$13::text)",
  }),
});

export const controlOperationV8Version = "pro-control-operation-functions-v8";
const definitionsV8 = scopedDefinitions("v8");
const functionDdlV8 = definitionsV8
  .map((definition) => {
    const signature = `pqe_control.${definition.name}(${definition.argumentTypes})`;

    return `CREATE FUNCTION pqe_control.${definition.name}(${definition.arguments})
RETURNS TABLE(${definition.returns})
LANGUAGE plpgsql VOLATILE SECURITY INVOKER PARALLEL UNSAFE
SET search_path TO pg_catalog, pqe_control, pg_temp
AS $pqe_operation_v8$${definition.body}$pqe_operation_v8$;
REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${signature} TO pqe_control_writer;`;
  })
  .join("\n\n");
const immutableDdlV8 = `${authorityEpochFenceInstallSql}\n\n${functionDdlV8}\n`;
export const controlOperationV8Digest: string = createHash("sha256")
  .update(immutableDdlV8)
  .digest("hex");
/** Additive owner DDL; legacy functions, the shared command mutex and stored outcomes are preserved. */
export const controlOperationV8InstallSql = `${immutableDdlV8}
INSERT INTO pqe_control.operation_function_installations(version,digest)
VALUES('${controlOperationV8Version}','${controlOperationV8Digest}');\n`;
export const controlOperationV8Definitions: readonly ControlOperationFunctionDefinition[] =
  Object.freeze([
    ...definitionsV8.map((definition) =>
      Object.freeze({
        signature: `pqe_control.${definition.name}(${definition.argumentTypes})`,
        body: definition.body,
        result: `TABLE(${definition.returns.split(",").join(", ")})`,
      }),
    ),
    controlCommandLockDefinition,
  ]);
export const controlOperationV8AttestationSql: string =
  controlFunctionAttestationSql("operations_v8");
export const controlOperationV8Queries: typeof controlOperationV7Queries = Object.freeze({
  begin: Object.freeze({
    name: "pqe_control_operation_begin_v8",
    text: "SELECT * FROM pqe_control.operation_begin_v8($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text,$6::text,$7::text,$8::text,$9::jsonb,$10::jsonb,$11::integer)",
  }),
  acquired: Object.freeze({
    name: "pqe_control_operation_acquired_v8",
    text: "SELECT * FROM pqe_control.operation_acquired_v8($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text,$6::text,$7::text,$8::text,$9::jsonb,$10::jsonb,$11::text)",
  }),
  settle: Object.freeze({
    name: "pqe_control_operation_settle_v8",
    text: "SELECT * FROM pqe_control.operation_settle_v8($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text,$6::text,$7::text,$8::text,$9::jsonb,$10::text,$11::integer,$12::jsonb,$13::text)",
  }),
});
