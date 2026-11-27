import { createHash } from "node:crypto";
import { controlFunctionAttestationSql } from "./function-attestation.ts";

export const controlOutcomeLookupVersion = "pro-control-outcome-lookup-v1";
export const controlOutcomeLookupLedger = "pqe_control.outcome_lookup_installations";
export const controlOutcomeLookupSignature =
  "pqe_control.outcome_lookup_v1(uuid,uuid,text,boolean,text)";

function lookupBody(version: 1 | 2): string {
  const commandLock =
    version === 2 ? "  PERFORM locked FROM pqe_control.command_lock_v1(p_command_id);\n\n" : "";

  return `
DECLARE
  v_generation record;
  v_outcome record;
BEGIN
  IF p_generation IS NULL OR p_command_id IS NULL OR p_requires_active IS NULL
    OR p_hash IS NULL OR p_hash !~ '^[a-f0-9]{64}$'
    OR (p_credential_hash IS NOT NULL AND p_credential_hash !~ '^[a-f0-9]{64}$') THEN
    RETURN QUERY SELECT 'argument_rejected'::text,NULL::jsonb;
    RETURN;
  END IF;
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RETURN QUERY SELECT 'isolation_unsupported'::text,NULL::jsonb;
    RETURN;
  END IF;
  IF p_credential_hash IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pqe_control.generations AS g
    WHERE g.id=p_generation AND g.token_hash=p_credential_hash
  ) THEN
    RETURN QUERY SELECT 'forbidden'::text,NULL::jsonb;
    RETURN;
  END IF;

${commandLock}  PERFORM g.id FROM pqe_control.generations AS g WHERE g.id=p_generation FOR SHARE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'forbidden'::text,NULL::jsonb;
    RETURN;
  END IF;

  -- VOLATILE statements take fresh READ COMMITTED snapshots after the lock wait.
  -- No additional application await or protocol round trip is needed before commit.
  SELECT g.state,g.token_hash INTO v_generation
  FROM pqe_control.generations AS g WHERE g.id=p_generation;
  IF v_generation.state IN ('retired','fenced')
    OR (p_requires_active AND v_generation.state <> 'active')
    OR (p_credential_hash IS NOT NULL AND v_generation.token_hash IS DISTINCT FROM p_credential_hash) THEN
    RETURN QUERY SELECT 'forbidden'::text,NULL::jsonb;
    RETURN;
  END IF;

  SELECT o.command_hash,o.outcome INTO v_outcome
  FROM pqe_control.outcomes AS o
  WHERE o.command_id=p_command_id AND o.scope_generation=p_generation;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'missing'::text,NULL::jsonb;
    RETURN;
  END IF;
  IF v_outcome.command_hash IS DISTINCT FROM p_hash THEN
    RETURN QUERY SELECT 'conflict'::text,NULL::jsonb;
    RETURN;
  END IF;

  RETURN QUERY SELECT 'found'::text,v_outcome.outcome;
END;
`;
}

const body = lookupBody(1);
const immutableDdl = `CREATE TABLE pqe_control.outcome_lookup_installations(
  version text PRIMARY KEY,digest text NOT NULL CHECK(length(digest)=64),
  installed_by name NOT NULL DEFAULT current_user,installed_at timestamptz NOT NULL DEFAULT clock_timestamp());
REVOKE ALL ON pqe_control.outcome_lookup_installations FROM PUBLIC;
GRANT SELECT ON pqe_control.outcome_lookup_installations TO pqe_control_writer;

CREATE FUNCTION pqe_control.outcome_lookup_v1(
  p_generation uuid,p_command_id uuid,p_hash text,p_requires_active boolean,p_credential_hash text)
RETURNS TABLE(state text,value jsonb)
LANGUAGE plpgsql VOLATILE SECURITY INVOKER PARALLEL UNSAFE
SET search_path TO pg_catalog, pqe_control, pg_temp
AS $pqe_outcome_lookup_v1$${body}$pqe_outcome_lookup_v1$;
REVOKE ALL ON FUNCTION ${controlOutcomeLookupSignature} FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${controlOutcomeLookupSignature} TO pqe_control_writer;
`;

export const controlOutcomeLookupDigest = createHash("sha256").update(immutableDdl).digest("hex");
/** DDL only; applying it is an explicit infrastructure-owner operation. */
export const controlOutcomeLookupInstallSql = `${immutableDdl}
INSERT INTO pqe_control.outcome_lookup_installations(version,digest)
VALUES('${controlOutcomeLookupVersion}','${controlOutcomeLookupDigest}');
`;
export const controlOutcomeLookupDefinitions = Object.freeze([
  Object.freeze({
    signature: controlOutcomeLookupSignature,
    body,
    result: "TABLE(state text, value jsonb)",
  }),
]);
export const controlOutcomeLookupAttestationSql =
  controlFunctionAttestationSql("outcome_lookup_v1");
export const controlOutcomeLookupQuery = Object.freeze({
  name: "pqe_control_outcome_lookup_v1",
  text: "SELECT * FROM pqe_control.outcome_lookup_v1($1::uuid,$2::uuid,$3::text,$4::boolean,$5::text)",
});

export const controlOutcomeLookupV2Version = "pro-control-outcome-lookup-v2";
export const controlOutcomeLookupV2Signature =
  "pqe_control.outcome_lookup_v2(uuid,uuid,text,boolean,text)";

const bodyV2 = lookupBody(2);
const immutableV2Ddl = `CREATE FUNCTION pqe_control.outcome_lookup_v2(
  p_generation uuid,p_command_id uuid,p_hash text,p_requires_active boolean,p_credential_hash text)
RETURNS TABLE(state text,value jsonb)
LANGUAGE plpgsql VOLATILE SECURITY INVOKER PARALLEL UNSAFE
SET search_path TO pg_catalog, pqe_control, pg_temp
AS $pqe_outcome_lookup_v2$${bodyV2}$pqe_outcome_lookup_v2$;
REVOKE ALL ON FUNCTION ${controlOutcomeLookupV2Signature} FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${controlOutcomeLookupV2Signature} TO pqe_control_writer;
`;

export const controlOutcomeLookupV2Digest = createHash("sha256")
  .update(immutableV2Ddl)
  .digest("hex");
/** Additive DDL only; the owner must first install the attested V7 command-lock helper. */
export const controlOutcomeLookupV2InstallSql = `${immutableV2Ddl}
INSERT INTO pqe_control.outcome_lookup_installations(version,digest)
VALUES('${controlOutcomeLookupV2Version}','${controlOutcomeLookupV2Digest}');
`;
export const controlOutcomeLookupV2Definitions = Object.freeze([
  Object.freeze({
    signature: controlOutcomeLookupV2Signature,
    body: bodyV2,
    result: "TABLE(state text, value jsonb)",
  }),
]);
export const controlOutcomeLookupV2AttestationSql =
  controlFunctionAttestationSql("outcome_lookup_v2");
export const controlOutcomeLookupV2Query = Object.freeze({
  name: "pqe_control_outcome_lookup_v2",
  text: "SELECT * FROM pqe_control.outcome_lookup_v2($1::uuid,$2::uuid,$3::text,$4::boolean,$5::text)",
});
