import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const roles = Object.freeze([
  "pqe_control_writer_1",
  "pqe_control_writer_2",
  "pqe_control_writer_3",
  "pqe_provider_writer_1",
  "pqe_provider_writer_2",
]);
const rowSchema = z.strictObject({
  role: z.enum(roles),
  superuser: z.literal(false),
  createRole: z.literal(false),
  bypassRls: z.literal(false),
  connectionLimit: z.literal(2),
  settings: z.array(z.string().min(1).max(512)).max(32),
});
const settings = Object.freeze(["wal_init_zero=on", "wal_recycle=on"]);
const policy = Object.freeze({
  version: 1,
  scope: "database_role_defaults",
  database: "pqe_pro_control",
  roles: Object.freeze(
    roles.map((role) => Object.freeze({ role, walInitZero: "on", walRecycle: "on" })),
  ),
});

export function expectedControlWriterWalPolicy(qualificationSet) {
  return qualificationSet === "candidate-20261104-rc11" ||
    qualificationSet === "candidate-20261112-m5-rc12"
    ? policy
    : null;
}

export function parseControlWriterWalPolicy(raw, qualificationSet) {
  const expected = expectedControlWriterWalPolicy(qualificationSet);
  if (!isDeepStrictEqual(raw ?? null, expected)) {
    throw new Error("CONTROL_WRITER_WAL_POLICY_MISMATCH");
  }

  return expected;
}

async function readRows(client) {
  const result = await client.query({
    text: 'SELECT r.rolname AS role,r.rolsuper AS superuser,r.rolcreaterole AS "createRole",r.rolbypassrls AS "bypassRls",r.rolconnlimit AS "connectionLimit",coalesce(s.setconfig,\'{}\'::text[]) AS settings FROM pg_roles r LEFT JOIN pg_db_role_setting s ON s.setrole=r.oid AND s.setdatabase=(SELECT oid FROM pg_database WHERE datname=current_database()) WHERE current_database()=\'pqe_pro_control\' AND r.rolname=ANY($1::text[]) ORDER BY r.rolname',
    values: [roles],
  });
  const rows = z.array(rowSchema).length(roles.length).parse(result.rows);
  if (
    !isDeepStrictEqual(
      rows.map((row) => row.role),
      roles,
    )
  ) {
    throw new Error("CONTROL_WRITER_WAL_ROLE_SET");
  }

  return rows;
}

export async function verifyControlWriterWalPolicy(client, qualificationSet) {
  const expected = expectedControlWriterWalPolicy(qualificationSet);
  if (expected === null) {
    return null;
  }

  const rows = await readRows(client);
  if (rows.some((row) => !isDeepStrictEqual([...row.settings].sort(), settings))) {
    throw new Error("CONTROL_WRITER_WAL_SETTINGS_DRIFT");
  }

  return expected;
}

/** Called only inside the guarded reference bootstrap's existing transaction. */
export async function installControlWriterWalPolicy(client, qualificationSet) {
  if (expectedControlWriterWalPolicy(qualificationSet) === null) {
    return;
  }

  const rows = await readRows(client);
  if (
    rows.some(
      (row) => row.settings.length !== 0 && !isDeepStrictEqual([...row.settings].sort(), settings),
    )
  ) {
    throw new Error("CONTROL_WRITER_WAL_INSTALLATION_CONFLICT");
  }

  for (const row of rows) {
    if (row.settings.length !== 0) {
      continue;
    }

    // Role names are exact schema-validated members of the fixed list above.
    await client.query(
      `ALTER ROLE "${row.role}" IN DATABASE pqe_pro_control SET wal_init_zero='on'`,
    );
    await client.query(`ALTER ROLE "${row.role}" IN DATABASE pqe_pro_control SET wal_recycle='on'`);
  }

  await verifyControlWriterWalPolicy(client, qualificationSet);
}
