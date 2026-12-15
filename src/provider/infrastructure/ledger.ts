import { createHash } from "node:crypto";

export const providerLedgerVersion = "pro-provider-ledger-v1";

/** Owner-installed in the existing pqe_control schema. No startup migrations. */
export const providerLedgerInstallSql = `CREATE TABLE pqe_control.provider_operations(provider_id uuid NOT NULL,operation_id text NOT NULL CHECK(length(operation_id)=64),generation uuid NOT NULL,owner_runtime text,owner_container text,state text NOT NULL CHECK(state IN('running','unknown','settled')),outcome text CHECK(outcome IN('ready','cancelled','rejected')),value jsonb,revision bigint NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),PRIMARY KEY(provider_id,operation_id));
CREATE TABLE pqe_control.provider_identity(singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),provider_id uuid NOT NULL,maximum_operations integer NOT NULL CHECK(maximum_operations>0));
GRANT USAGE ON SCHEMA pqe_control,pqe_meta TO pqe_provider_writer;
GRANT SELECT ON pqe_meta.identity TO pqe_provider_writer;
GRANT SELECT,INSERT,UPDATE ON pqe_control.provider_operations,pqe_control.provider_identity TO pqe_provider_writer;
ALTER TABLE pqe_control.provider_identity ADD COLUMN owner_epoch bigint NOT NULL DEFAULT 0, ADD COLUMN owner_generation uuid, ADD COLUMN owner_runtime text, ADD COLUMN owner_container text, ADD COLUMN active_limit integer NOT NULL DEFAULT 24 CHECK(active_limit BETWEEN 1 AND 24), ADD COLUMN stored_operations integer NOT NULL DEFAULT 0 CHECK(stored_operations BETWEEN 0 AND 1000000);
ALTER TABLE pqe_control.provider_operations ADD COLUMN owner_generation uuid, ADD COLUMN input_hash text;
CREATE INDEX provider_unsettled ON pqe_control.provider_operations(provider_id) WHERE state<>'settled';
CREATE TABLE pqe_control.provider_generations(id uuid PRIMARY KEY,runtime_id text NOT NULL,container_id text NOT NULL,artifact_hash text NOT NULL,state text NOT NULL CHECK(state IN('active','retired')),created_at timestamptz NOT NULL DEFAULT clock_timestamp());
GRANT SELECT,INSERT,UPDATE ON pqe_control.provider_generations TO pqe_provider_writer;`;

export const providerLedgerDigest = createHash("sha256")
  .update(providerLedgerInstallSql)
  .digest("hex");
