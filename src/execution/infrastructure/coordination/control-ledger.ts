import { createHash } from "node:crypto";
import {
  controlOperationV6Digest,
  controlOperationV6InstallSql,
  controlOperationV6Version,
  controlOperationV7Digest,
  controlOperationV7InstallSql,
  controlOperationV7Version,
  controlOperationV8Digest,
  controlOperationV8InstallSql,
  controlOperationV8Version,
} from "./operation-functions.ts";
import {
  controlOutcomeLookupDigest,
  controlOutcomeLookupInstallSql,
  controlOutcomeLookupV2Digest,
  controlOutcomeLookupV2InstallSql,
  controlOutcomeLookupV2Version,
  controlOutcomeLookupVersion,
} from "./outcome-lookup-function.ts";
import {
  registeredSessionBorrowV1Digest,
  registeredSessionBorrowV1InstallSql,
  registeredSessionBorrowV1Version,
  registeredSessionBorrowV2Digest,
  registeredSessionBorrowV2InstallSql,
  registeredSessionBorrowV2Version,
} from "./registered-session-function.ts";

export const controlLedgerVersion = "pro-control-ledger-v1";

/**
 * The tables, indexes and grants of the `pqe_control` schema that the coordination store and its
 * owner-installed functions use. It is the end state of the qualified fixture chain (control
 * schema, v2, v3 and v5) without the provider ledger, and a test pins that equivalence on
 * PostgreSQL 17 and 18.
 *
 * Prerequisites, created by the infrastructure owner beforehand: the schema `pqe_meta` with the
 * table `pqe_meta.identity(singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), server_id
 * uuid NOT NULL)` and its one row, and the NOLOGIN role `pqe_control_writer`. Writer logins are
 * members of that role.
 */
export const controlLedgerInstallSql = `CREATE SCHEMA pqe_control;
REVOKE ALL ON SCHEMA pqe_control FROM PUBLIC;
CREATE TABLE pqe_control.authority(singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),epoch bigint NOT NULL CHECK(epoch>=0),owner uuid,lease_until timestamptz NOT NULL DEFAULT '-infinity');
INSERT INTO pqe_control.authority(epoch) VALUES(0);
CREATE TABLE pqe_control.budgets(server_id uuid PRIMARY KEY,max_units integer NOT NULL CHECK(max_units>0),operations_reserve integer NOT NULL CHECK(operations_reserve>=0),controller_units integer NOT NULL CHECK(controller_units>=0),generation_units integer NOT NULL DEFAULT 13 CHECK(generation_units>0),CHECK(operations_reserve+controller_units<=max_units));
CREATE TABLE pqe_control.generations(id uuid PRIMARY KEY,token_hash text NOT NULL CHECK(length(token_hash)=64),artifact_hash text NOT NULL CHECK(length(artifact_hash)=64),runtime_id text NOT NULL,container_id text NOT NULL,state text NOT NULL CHECK(state IN('active','draining','orphan','fenced','retired')),created_epoch bigint NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),fencing_evidence jsonb,operation_count integer NOT NULL DEFAULT 0 CHECK(operation_count BETWEEN 0 AND 1000000),boot_id uuid);
CREATE TABLE pqe_control.allocations(generation uuid NOT NULL REFERENCES pqe_control.generations,server_id uuid NOT NULL REFERENCES pqe_control.budgets,units integer NOT NULL CHECK(units>0),PRIMARY KEY(generation,server_id));
CREATE TABLE pqe_control.operations(generation uuid NOT NULL REFERENCES pqe_control.generations,operation_id text NOT NULL CHECK(octet_length(operation_id)<=256),source_id text NOT NULL,phase text NOT NULL CHECK(phase IN('acquiring','running','debt','settled')),resource_identity jsonb,unknown_remote_outcomes integer NOT NULL DEFAULT 0 CHECK(unknown_remote_outcomes>=0),created_epoch bigint NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),PRIMARY KEY(generation,operation_id));
CREATE TABLE pqe_control.outcomes(command_id uuid PRIMARY KEY,command_hash text NOT NULL CHECK(length(command_hash)=64),outcome jsonb NOT NULL,epoch bigint NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),scope_generation uuid);
CREATE TABLE pqe_control.resources(generation uuid NOT NULL REFERENCES pqe_control.generations,resource_hash text NOT NULL CHECK(length(resource_hash)=64),identity jsonb NOT NULL,PRIMARY KEY(generation,resource_hash));
CREATE INDEX operations_unsettled ON pqe_control.operations(generation,source_id) WHERE phase<>'settled';
CREATE INDEX outcomes_scope ON pqe_control.outcomes(scope_generation,command_id);
CREATE INDEX operations_recent ON pqe_control.operations(created_at DESC,generation,operation_id);
CREATE INDEX generations_recent ON pqe_control.generations(created_at DESC,id);
GRANT USAGE ON SCHEMA pqe_control,pqe_meta TO pqe_control_writer;
GRANT SELECT ON pqe_meta.identity TO pqe_control_writer;
GRANT SELECT,INSERT,UPDATE ON pqe_control.authority,pqe_control.budgets,pqe_control.generations,pqe_control.allocations,pqe_control.operations,pqe_control.outcomes TO pqe_control_writer;
GRANT SELECT,INSERT ON pqe_control.resources TO pqe_control_writer;
`;

export const controlLedgerDigest: string = createHash("sha256")
  .update(controlLedgerInstallSql)
  .digest("hex");

export interface ControlInstallationStep {
  readonly version: string;
  readonly digest: string;
  readonly installSql: string;
}

/**
 * Everything the current coordination store needs, in installation order. Run each step once, as
 * the infrastructure owner, in its own transaction. A step creates its objects without `IF NOT
 * EXISTS` or `OR REPLACE`, so repeating or overlapping a step fails instead of passing silently. The
 * store never executes DDL: at startup it attests the current function versions.
 */
export const controlInstallationSteps: readonly ControlInstallationStep[] = Object.freeze(
  [
    {
      version: controlLedgerVersion,
      digest: controlLedgerDigest,
      installSql: controlLedgerInstallSql,
    },
    {
      version: controlOperationV6Version,
      digest: controlOperationV6Digest,
      installSql: controlOperationV6InstallSql,
    },
    {
      version: controlOutcomeLookupVersion,
      digest: controlOutcomeLookupDigest,
      installSql: controlOutcomeLookupInstallSql,
    },
    {
      version: controlOperationV7Version,
      digest: controlOperationV7Digest,
      installSql: controlOperationV7InstallSql,
    },
    {
      version: controlOutcomeLookupV2Version,
      digest: controlOutcomeLookupV2Digest,
      installSql: controlOutcomeLookupV2InstallSql,
    },
    {
      version: registeredSessionBorrowV1Version,
      digest: registeredSessionBorrowV1Digest,
      installSql: registeredSessionBorrowV1InstallSql,
    },
    {
      version: controlOperationV8Version,
      digest: controlOperationV8Digest,
      installSql: controlOperationV8InstallSql,
    },
    {
      version: registeredSessionBorrowV2Version,
      digest: registeredSessionBorrowV2Digest,
      installSql: registeredSessionBorrowV2InstallSql,
    },
  ].map((step) => Object.freeze(step)),
);
