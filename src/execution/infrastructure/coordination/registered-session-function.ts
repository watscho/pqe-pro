import { createHash } from "node:crypto";
import { controlFunctionAttestationSql } from "./function-attestation.ts";

export const registeredSessionBorrowV1Version = "pro-control-registered-session-borrow-v1";
export const registeredSessionBorrowV1Signature =
  "pqe_control.operation_begin_registered_v1(uuid,text,uuid,uuid,text,text,text,text,jsonb,jsonb,text,integer)";

function registeredSessionBody(version: 1 | 2): string {
  const authorityLock = version === 1 ? "SHARE" : "KEY SHARE";

  return `
DECLARE
  v_owner uuid;
  v_epoch text;
  v_lease timestamptz;
  v_generation record;
  v_previous record;
  v_saved record;
  v_locked boolean;
  v_changed integer;
  v_count integer;
BEGIN
  IF p_owner IS NULL OR p_generation IS NULL OR p_command_id IS NULL
    OR p_epoch IS NULL OR p_epoch !~ '^(0|[1-9][0-9]*)$'
    OR p_command_hash IS NULL OR p_command_hash !~ '^[a-f0-9]{64}$'
    OR (p_credential_hash IS NOT NULL AND p_credential_hash !~ '^[a-f0-9]{64}$')
    OR p_operation_id IS NULL OR pg_catalog.octet_length(p_operation_id) NOT BETWEEN 1 AND 256
    OR p_source_id IS NULL OR pg_catalog.char_length(p_source_id) NOT BETWEEN 1 AND 128
    OR p_max_operations IS NULL OR p_max_operations NOT BETWEEN 1 AND 6
    OR p_resource_hash IS NULL OR p_resource_hash !~ '^[a-f0-9]{64}$' THEN
    RETURN QUERY SELECT 'CONTROL_ARGUMENT_REJECTED'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RETURN QUERY SELECT 'CONTROL_OPERATION_ISOLATION_UNSUPPORTED'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  IF p_expected IS NULL OR pg_catalog.jsonb_typeof(p_expected) <> 'object'
    OR pg_catalog.jsonb_typeof(p_expected->'generation') IS DISTINCT FROM 'string'
    OR p_expected IS DISTINCT FROM pg_catalog.jsonb_build_object(
      'generation',p_expected->>'generation','operationId',p_operation_id,'sourceId',p_source_id) THEN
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

  -- Only the exact registered PostgreSQL identity is eligible; generic/provider identities are not.
  IF p_identity IS NULL OR pg_catalog.jsonb_typeof(p_identity) <> 'object'
    OR pg_catalog.octet_length(p_identity::text) > 4096
    OR p_identity IS DISTINCT FROM pg_catalog.jsonb_build_object(
      'serverId',p_identity->'serverId','database',p_identity->'database','role',p_identity->'role',
      'pid',p_identity->'pid','backendStart',p_identity->'backendStart','generation',p_identity->'generation')
    OR pg_catalog.jsonb_typeof(p_identity->'serverId') IS DISTINCT FROM 'string'
    OR pg_catalog.jsonb_typeof(p_identity->'database') IS DISTINCT FROM 'string'
    OR pg_catalog.jsonb_typeof(p_identity->'role') IS DISTINCT FROM 'string'
    OR pg_catalog.jsonb_typeof(p_identity->'pid') IS DISTINCT FROM 'number'
    OR pg_catalog.jsonb_typeof(p_identity->'backendStart') IS DISTINCT FROM 'string'
    OR pg_catalog.jsonb_typeof(p_identity->'generation') IS DISTINCT FROM 'string'
    OR pg_catalog.char_length(p_identity->>'database') NOT BETWEEN 1 AND 63
    OR (p_identity->>'role') !~ '^[a-z_][a-z0-9_]{0,62}$'
    OR (p_identity->>'pid') !~ '^[1-9][0-9]{0,9}$'
    OR pg_catalog.char_length(p_identity->>'backendStart') NOT BETWEEN 1 AND 64 THEN
    RETURN QUERY SELECT 'REGISTERED_RESOURCE_UNSUPPORTED'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  IF NOT pg_catalog.pg_input_is_valid(p_identity->>'serverId','uuid')
    OR NOT pg_catalog.pg_input_is_valid(p_identity->>'generation','uuid')
    OR NOT pg_catalog.pg_input_is_valid(p_identity->>'pid','integer')
    OR NOT pg_catalog.pg_input_is_valid(p_identity->>'backendStart','timestamp with time zone') THEN
    RETURN QUERY SELECT 'REGISTERED_RESOURCE_UNSUPPORTED'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  IF NOT pg_catalog.isfinite((p_identity->>'backendStart')::timestamptz) THEN
    RETURN QUERY SELECT 'REGISTERED_RESOURCE_UNSUPPORTED'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  IF (p_identity->>'generation')::uuid IS DISTINCT FROM p_generation THEN
    RETURN QUERY SELECT 'FOREIGN_RESOURCE_GENERATION'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  IF p_credential_hash IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pqe_control.generations AS g
    WHERE g.id=p_generation AND g.token_hash=p_credential_hash AND g.state='active'
  ) THEN
    RETURN QUERY SELECT 'GENERATION_FENCED'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;

  -- Keep the same command, authority, generation and ordered-budget lock direction as V7.
  SELECT l.locked INTO v_locked FROM pqe_control.command_lock_v1(p_command_id) AS l;
  IF v_locked IS DISTINCT FROM true THEN
    RETURN QUERY SELECT 'CONTROL_ARGUMENT_REJECTED'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  PERFORM a.singleton FROM pqe_control.authority AS a WHERE a.singleton FOR ${authorityLock};
  SELECT a.owner,a.epoch::text,a.lease_until INTO v_owner,v_epoch,v_lease
  FROM pqe_control.authority AS a WHERE a.singleton;
  IF NOT FOUND OR v_owner IS DISTINCT FROM p_owner OR v_epoch IS DISTINCT FROM p_epoch
    OR v_lease <= pg_catalog.clock_timestamp() THEN
    RETURN QUERY SELECT 'STALE_AUTHORITY_EPOCH'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  PERFORM g.id FROM pqe_control.generations AS g WHERE g.id=p_generation FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'GENERATION_FENCED'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  SELECT g.state,g.token_hash,g.operation_count,g.boot_id INTO v_generation
  FROM pqe_control.generations AS g WHERE g.id=p_generation;
  SELECT a.owner,a.epoch::text,a.lease_until INTO v_owner,v_epoch,v_lease
  FROM pqe_control.authority AS a WHERE a.singleton;
  IF v_owner IS DISTINCT FROM p_owner OR v_epoch IS DISTINCT FROM p_epoch
    OR v_lease <= pg_catalog.clock_timestamp() THEN
    RETURN QUERY SELECT 'STALE_AUTHORITY_EPOCH'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  IF v_generation.state <> 'active'
    OR (p_credential_hash IS NOT NULL AND v_generation.token_hash IS DISTINCT FROM p_credential_hash) THEN
    RETURN QUERY SELECT 'GENERATION_FENCED'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;

  PERFORM b.server_id FROM pqe_control.budgets AS b
  JOIN pqe_control.allocations AS a ON a.server_id=b.server_id
  WHERE a.generation=p_generation ORDER BY b.server_id FOR SHARE OF b;

  -- A budget wait cannot precede replay or mutation without fresh authorization and lifecycle facts.
  SELECT g.state,g.token_hash,g.operation_count,g.boot_id INTO v_generation
  FROM pqe_control.generations AS g WHERE g.id=p_generation;
  SELECT a.owner,a.epoch::text,a.lease_until INTO v_owner,v_epoch,v_lease
  FROM pqe_control.authority AS a WHERE a.singleton;
  IF v_owner IS DISTINCT FROM p_owner OR v_epoch IS DISTINCT FROM p_epoch
    OR v_lease <= pg_catalog.clock_timestamp() THEN
    RETURN QUERY SELECT 'STALE_AUTHORITY_EPOCH'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  IF v_generation.state <> 'active'
    OR (p_credential_hash IS NOT NULL AND v_generation.token_hash IS DISTINCT FROM p_credential_hash) THEN
    RETURN QUERY SELECT 'GENERATION_FENCED'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  IF v_generation.boot_id IS NULL THEN
    RETURN QUERY SELECT 'WORKER_BOOT_NOT_BOUND'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pqe_control.allocations AS a
    WHERE a.generation=p_generation AND a.server_id=(p_identity->>'serverId')::uuid) THEN
    RETURN QUERY SELECT 'RESOURCE_OUTSIDE_GENERATION_BUDGET'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pqe_control.resources AS r
    WHERE r.generation=p_generation AND r.resource_hash=p_resource_hash AND r.identity=p_identity) THEN
    RETURN QUERY SELECT 'REGISTERED_RESOURCE_NOT_REGISTERED'::text,false,NULL::jsonb,0,0;
    RETURN;
  END IF;

  SELECT o.command_hash,o.outcome,o.scope_generation INTO v_previous
  FROM pqe_control.outcomes AS o WHERE o.command_id=p_command_id;
  IF FOUND THEN
    IF v_previous.command_hash IS DISTINCT FROM p_command_hash THEN
      RETURN QUERY SELECT 'IDEMPOTENCY_BODY_CONFLICT'::text,false,NULL::jsonb,0,0;
      RETURN;
    END IF;
    IF v_previous.scope_generation IS DISTINCT FROM p_generation OR v_previous.outcome IS DISTINCT FROM p_expected THEN
      RAISE EXCEPTION 'REGISTERED_SESSION_REPLAY_OUTCOME_INVALID';
    END IF;
    RETURN QUERY SELECT NULL::text,true,v_previous.outcome,0,0;
    RETURN;
  END IF;
  IF v_generation.operation_count >= 1000000 THEN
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

  -- Membership authorizes a local loan of an existing session; it grants no new physical operation.
  INSERT INTO pqe_control.operations(generation,operation_id,source_id,phase,created_epoch,resource_identity)
  VALUES(p_generation,p_operation_id,p_source_id,'running',p_epoch::bigint,p_identity);
  GET DIAGNOSTICS v_changed = ROW_COUNT;
  IF v_changed <> 1 THEN RAISE EXCEPTION 'OPERATION_INTENT_COUNTER_REJECTED'; END IF;
  UPDATE pqe_control.generations AS g SET operation_count=g.operation_count+1
  WHERE g.id=p_generation RETURNING g.operation_count INTO v_count;
  GET DIAGNOSTICS v_changed = ROW_COUNT;
  IF v_changed <> 1 OR v_count IS DISTINCT FROM v_generation.operation_count+1 THEN
    RAISE EXCEPTION 'OPERATION_INTENT_COUNTER_REJECTED';
  END IF;
  INSERT INTO pqe_control.outcomes AS saved(command_id,command_hash,outcome,epoch,scope_generation)
  VALUES(p_command_id,p_command_hash,p_expected,p_epoch::bigint,p_generation)
  RETURNING saved.command_id,saved.command_hash,saved.outcome,saved.scope_generation,saved.epoch INTO v_saved;
  GET DIAGNOSTICS v_changed = ROW_COUNT;
  IF v_changed <> 1 OR v_saved.outcome IS DISTINCT FROM p_expected
    OR v_saved.command_id IS DISTINCT FROM p_command_id OR v_saved.command_hash IS DISTINCT FROM p_command_hash
    OR v_saved.scope_generation IS DISTINCT FROM p_generation OR v_saved.epoch IS DISTINCT FROM p_epoch::bigint THEN
    RAISE EXCEPTION 'OPERATION_OUTCOME_REJECTED';
  END IF;

  RETURN QUERY SELECT NULL::text,false,v_saved.outcome,1,1;
END;
`;
}

const body = registeredSessionBody(1);
const immutableDdl = `CREATE FUNCTION pqe_control.operation_begin_registered_v1(
  p_owner uuid,p_epoch text,p_generation uuid,p_command_id uuid,p_command_hash text,p_credential_hash text,
  p_operation_id text,p_source_id text,p_expected jsonb,p_identity jsonb,p_resource_hash text,p_max_operations integer)
RETURNS TABLE(error text,replayed boolean,outcome jsonb,changed_count integer,outcome_count integer)
LANGUAGE plpgsql VOLATILE SECURITY INVOKER PARALLEL UNSAFE
SET search_path TO pg_catalog, pqe_control, pg_temp
AS $pqe_registered_session_v1$${body}$pqe_registered_session_v1$;
REVOKE ALL ON FUNCTION ${registeredSessionBorrowV1Signature} FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${registeredSessionBorrowV1Signature} TO pqe_control_writer;
`;

export const registeredSessionBorrowV1Digest = createHash("sha256")
  .update(immutableDdl)
  .digest("hex");
/** Additive owner DDL only; existing function definitions and ledger tuples remain unchanged. */
export const registeredSessionBorrowV1InstallSql = `${immutableDdl}
INSERT INTO pqe_control.operation_function_installations(version,digest)
VALUES('${registeredSessionBorrowV1Version}','${registeredSessionBorrowV1Digest}');
`;
export const registeredSessionBorrowV1Definitions = Object.freeze([
  Object.freeze({
    signature: registeredSessionBorrowV1Signature,
    body,
    result:
      "TABLE(error text, replayed boolean, outcome jsonb, changed_count integer, outcome_count integer)",
  }),
]);
export const registeredSessionBorrowV1AttestationSql = controlFunctionAttestationSql(
  "registered_session_borrow_v1",
);
export const registeredSessionBorrowV1Query = Object.freeze({
  name: "pqe_control_operation_begin_registered_v1",
  text: "SELECT * FROM pqe_control.operation_begin_registered_v1($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text,$6::text,$7::text,$8::text,$9::jsonb,$10::jsonb,$11::text,$12::integer)",
});

export const registeredSessionBorrowV2Version = "pro-control-registered-session-borrow-v2";
export const registeredSessionBorrowV2Signature =
  "pqe_control.operation_begin_registered_v2(uuid,text,uuid,uuid,text,text,text,text,jsonb,jsonb,text,integer)";
const bodyV2 = registeredSessionBody(2);
const immutableDdlV2 = `CREATE FUNCTION pqe_control.operation_begin_registered_v2(
  p_owner uuid,p_epoch text,p_generation uuid,p_command_id uuid,p_command_hash text,p_credential_hash text,
  p_operation_id text,p_source_id text,p_expected jsonb,p_identity jsonb,p_resource_hash text,p_max_operations integer)
RETURNS TABLE(error text,replayed boolean,outcome jsonb,changed_count integer,outcome_count integer)
LANGUAGE plpgsql VOLATILE SECURITY INVOKER PARALLEL UNSAFE
SET search_path TO pg_catalog, pqe_control, pg_temp
AS $pqe_registered_session_v2$${bodyV2}$pqe_registered_session_v2$;
REVOKE ALL ON FUNCTION ${registeredSessionBorrowV2Signature} FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${registeredSessionBorrowV2Signature} TO pqe_control_writer;
`;

export const registeredSessionBorrowV2Digest = createHash("sha256")
  .update(immutableDdlV2)
  .digest("hex");
/** Additive owner DDL only; existing function definitions and ledger tuples remain unchanged. */
export const registeredSessionBorrowV2InstallSql = `${immutableDdlV2}
INSERT INTO pqe_control.operation_function_installations(version,digest)
VALUES('${registeredSessionBorrowV2Version}','${registeredSessionBorrowV2Digest}');
`;
export const registeredSessionBorrowV2Definitions = Object.freeze([
  Object.freeze({
    signature: registeredSessionBorrowV2Signature,
    body: bodyV2,
    result:
      "TABLE(error text, replayed boolean, outcome jsonb, changed_count integer, outcome_count integer)",
  }),
]);
export const registeredSessionBorrowV2AttestationSql = controlFunctionAttestationSql(
  "registered_session_borrow_v2",
);
export const registeredSessionBorrowV2Query = Object.freeze({
  name: "pqe_control_operation_begin_registered_v2",
  text: "SELECT * FROM pqe_control.operation_begin_registered_v2($1::uuid,$2::text,$3::uuid,$4::uuid,$5::text,$6::text,$7::text,$8::text,$9::jsonb,$10::jsonb,$11::text,$12::integer)",
});
