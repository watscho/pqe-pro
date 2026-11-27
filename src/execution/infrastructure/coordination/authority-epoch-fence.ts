/** Owner-installed key: owner/epoch changes must conflict with in-flight KEY SHARE fences. */
export const authorityEpochFenceInstallSql = String.raw`CREATE UNIQUE INDEX authority_epoch_fence_v1 ON pqe_control.authority USING btree (singleton, owner, epoch);`;

/** Fixed metadata only; no caller-selected index, relation, key or operator class is accepted. */
export const authorityEpochFenceQualification = String.raw`EXISTS (
  SELECT 1 FROM pg_catalog.pg_index AS i
  JOIN pg_catalog.pg_class AS idx ON idx.oid=i.indexrelid
  JOIN pg_catalog.pg_class AS tbl ON tbl.oid=i.indrelid
  JOIN pg_catalog.pg_namespace AS ns ON ns.oid=idx.relnamespace
  JOIN pg_catalog.pg_am AS am ON am.oid=idx.relam
  WHERE idx.oid=pg_catalog.to_regclass('pqe_control.authority_epoch_fence_v1')
    AND tbl.oid=pg_catalog.to_regclass('pqe_control.authority')
    AND ns.nspname='pqe_control' AND tbl.relnamespace=ns.oid
    AND idx.relowner=tbl.relowner AND tbl.relowner=ns.nspowner
    AND idx.relkind='i' AND am.amname='btree'
    AND i.indisunique AND i.indimmediate AND i.indisvalid AND i.indisready AND i.indislive
    AND NOT i.indisprimary AND NOT i.indisexclusion AND NOT i.indnullsnotdistinct
    AND i.indnkeyatts=3 AND i.indnatts=3 AND i.indpred IS NULL AND i.indexprs IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_index AS other
      JOIN pg_catalog.pg_attribute AS lease ON lease.attrelid=other.indrelid AND lease.attname='lease_until'
      -- Tuple-lock key selection includes live simple unique indexes even when deferred or not ready/valid.
      WHERE other.indrelid=tbl.oid AND other.indisunique AND other.indislive
        AND other.indpred IS NULL AND other.indexprs IS NULL
        AND lease.attnum=ANY((other.indkey::smallint[])[0:other.indnkeyatts-1])
    )
    AND pg_catalog.pg_get_indexdef(idx.oid)=
      'CREATE UNIQUE INDEX authority_epoch_fence_v1 ON pqe_control.authority USING btree (singleton, owner, epoch)'
)`;
