import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile, access, statfs, realpath } from "node:fs/promises";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { resolve, join, isAbsolute } from "node:path";
import { Client } from "pg";
import { fixtureProducts } from "../tests/delivery/fixture-catalog.ts";
import { fixtureScopeA, fixtureScopeB } from "../tests/delivery/identities.ts";
import { localPostgresTarget, guardLocalPostgresPath } from "../tests/postgres/target.ts";

const target = localPostgresTarget();
const directory = target.directory;
const data = join(directory, "data");
const ownerFile = join(directory, "owner.json");
const readerFile = join(directory, "reader.json");
const port = 55432;
const database = "pqe_local_test";
const command = process.argv[2] ?? "up";
if (!["up", "down", "status"].includes(command)) {
  throw new Error("Use up, down or status");
}
const binary = (name) => (process.env.PQE_PG_BIN ? join(process.env.PQE_PG_BIN, name) : name);
const exists = async (path) => {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
};
const run = (name, args, quiet = false) => {
  const result = spawnSync(binary(name), args, { encoding: "utf8" });
  if (!quiet && result.stdout) {
    process.stdout.write(result.stdout);
  }
  if (result.status !== 0) {
    throw new Error(`${name} failed: ${result.stderr ?? result.error?.message ?? result.status}`);
  }
  return result;
};
for (const path of [directory, data, ownerFile, readerFile]) {
  await guardLocalPostgresPath(target, path);
}
let nativeBinaries;
if (target.nativeVersion !== undefined) {
  if (!process.env.PQE_PG_BIN || !isAbsolute(process.env.PQE_PG_BIN)) {
    throw new Error("M5_LEGACY_EXACT_NATIVE_BINARIES_REQUIRED");
  }
  nativeBinaries = {};
  for (const name of [
    "postgres",
    "pg_ctl",
    "initdb",
    "pg_isready",
    "pg_controldata",
    "pg_amcheck",
  ]) {
    const path = await realpath(binary(name));
    const version = spawnSync(path, ["--version"], {
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 4096,
    });
    if (
      version.status !== 0 ||
      !version.stdout.trim().endsWith(`(PostgreSQL) ${target.nativeVersion}`)
    ) {
      throw new Error("M5_LEGACY_NATIVE_VERSION_MISMATCH");
    }
    nativeBinaries[name] = {
      path,
      sha256: createHash("sha256")
        .update(await readFile(path))
        .digest("hex"),
    };
  }
}
const existed = await exists(directory);
if (target.clusterId !== undefined && existed && !(await exists(ownerFile))) {
  throw new Error("M5_LEGACY_PARTIAL_TARGET_REFUSED");
}
if (target.clusterId !== undefined && !existed) {
  const disk = await statfs(resolve("."), { bigint: true });
  if (disk.bavail * disk.bsize < 20n * 1024n ** 3n) {
    throw new Error("RC12_PROVISION_REQUIRES_20_GIB_FREE");
  }
}
await mkdir(directory, { recursive: true, mode: 0o700 });
let owner;
if (await exists(ownerFile)) {
  owner = JSON.parse(await readFile(ownerFile, "utf8"));
  if (
    owner.dataDirectory !== data ||
    owner.port !== port ||
    owner.database !== database ||
    owner.host !== "127.0.0.1" ||
    owner.user !== "pqe_cluster_owner" ||
    (target.clusterId !== undefined &&
      (owner.clusterId !== target.clusterId ||
        JSON.stringify(owner.nativeBinaries) !== JSON.stringify(nativeBinaries)))
  ) {
    throw new Error("OWNERSHIP_CONFIG_MISMATCH");
  }
} else {
  if (command !== "up") {
    throw new Error("No project-owned PostgreSQL cluster exists");
  }
  if (await exists(data)) {
    throw new Error("REFUSING_UNOWNED_DATA_DIRECTORY");
  }
  owner = {
    host: "127.0.0.1",
    port,
    database,
    user: "pqe_cluster_owner",
    password: randomBytes(24).toString("hex"),
    readerPassword: randomBytes(24).toString("hex"),
    clusterId: target.clusterId ?? randomUUID(),
    dataDirectory: data,
    ...(nativeBinaries === undefined ? {} : { nativeBinaries }),
  };
  await writeFile(ownerFile, JSON.stringify(owner, null, 2) + "\n", { mode: 0o600, flag: "wx" });
}
function nativeSystemIdentifier() {
  const output = run("pg_controldata", ["-D", data], true).stdout;
  const identifiers = [
    ...output.matchAll(/^Database system identifier:\s+([1-9][0-9]{0,19})\s*$/gmu),
  ];
  if (identifiers.length !== 1) {
    throw new Error("M5_LEGACY_SYSTEM_IDENTIFIER_UNCONFIRMED");
  }

  return identifiers[0][1];
}
if (target.clusterId !== undefined && (await exists(join(data, "PG_VERSION")))) {
  await guardLocalPostgresPath(target, join(data, "global", "pg_control"));
  if (owner.systemIdentifier !== nativeSystemIdentifier()) {
    throw new Error("M5_LEGACY_PHYSICAL_IDENTITY_CHANGED");
  }
}
const status = spawnSync(binary("pg_ctl"), ["-D", data, "status"], { encoding: "utf8" });
if (command === "status") {
  process.stdout.write(
    status.status === 0
      ? "Project-owned PostgreSQL is running on 127.0.0.1:55432\n"
      : "Project-owned PostgreSQL is stopped\n",
  );
  process.exit(status.status === 0 ? 0 : 1);
}
if (command === "down") {
  if (status.status === 0) {
    run("pg_ctl", ["-D", data, "-w", "-t", "10", "-m", "fast", "stop"]);
  }
  process.exit(0);
}
if (!(await exists(join(data, "PG_VERSION")))) {
  if (await exists(data)) {
    throw new Error("REFUSING_PARTIAL_DATA_DIRECTORY");
  }
  const passwordFile = join(directory, "init-password");
  await writeFile(passwordFile, owner.password + "\n", { mode: 0o600 });
  run("initdb", [
    "-D",
    data,
    "-U",
    owner.user,
    "--pwfile",
    passwordFile,
    "--auth-local=scram-sha-256",
    "--auth-host=scram-sha-256",
    "--encoding=UTF8",
    "--locale=C",
  ]);
  await mkdir(join(directory, "socket"), { recursive: true, mode: 0o700 });
  // This loopback TCP-only target exceeds macOS's Unix socket pathname limit.
  const socketDirectory = target.clusterId === undefined ? join(directory, "socket") : "";
  await writeFile(
    join(data, "postgresql.auto.conf"),
    `listen_addresses = '127.0.0.1'\nport = ${port}\nunix_socket_directories = '${socketDirectory.replaceAll("'", "''")}'\nmax_connections = 64\nshared_buffers = '32MB'\nlog_statement = 'none'\nlog_min_error_statement = 'fatal'\n`,
  );
  if (target.clusterId !== undefined) {
    owner.systemIdentifier = nativeSystemIdentifier();
    await writeFile(
      join(directory, "physical-seal.json"),
      JSON.stringify(
        {
          version: 1,
          clusterId: target.clusterId,
          host: "127.0.0.1",
          port,
          database,
          dataDirectory: data,
          systemIdentifier: owner.systemIdentifier,
          nativeVersion: target.nativeVersion,
          nativeBinaries,
        },
        null,
        2,
      ) + "\n",
      { flag: "wx", mode: 0o600 },
    );
    await writeFile(ownerFile, JSON.stringify(owner, null, 2) + "\n", { mode: 0o600 });
  }
}
if (status.status !== 0) {
  const probe = spawnSync(binary("pg_isready"), ["-h", "127.0.0.1", "-p", String(port)], {
    encoding: "utf8",
  });
  if (probe.status === 0) {
    throw new Error("REFUSING_OCCUPIED_POSTGRES_PORT");
  }
  run("pg_ctl", ["-D", data, "-l", join(directory, "server.log"), "-w", "-t", "10", "start"]);
}
const connection = {
  host: owner.host,
  port,
  user: owner.user,
  password: owner.password,
  database: "postgres",
  connectionTimeoutMillis: 1000,
  statement_timeout: 5000,
  application_name: "pqe.bootstrap",
};
const admin = new Client(connection);
await admin.connect();
try {
  const guard = await admin.query(
    "SELECT current_setting('data_directory') AS directory, current_setting('port')::integer AS port",
  );
  if (guard.rows[0]?.directory !== data || guard.rows[0]?.port !== port) {
    throw new Error("REFUSING_FOREIGN_CLUSTER");
  }
  const found = await admin.query("SELECT oid::text AS oid FROM pg_database WHERE datname = $1", [
    database,
  ]);
  if (found.rowCount && owner.databaseOid !== found.rows[0]?.oid) {
    throw new Error("REFUSING_UNOWNED_DATABASE");
  }
  if (!found.rowCount) {
    await admin.query("CREATE DATABASE pqe_local_test");
    const created = await admin.query(
      "SELECT oid::text AS oid FROM pg_database WHERE datname = $1",
      [database],
    );
    owner.databaseOid = created.rows[0]?.oid;
    await writeFile(ownerFile, JSON.stringify(owner, null, 2) + "\n", { mode: 0o600 });
  }
  await admin.query(
    "DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='pqe_schema_owner') THEN CREATE ROLE pqe_schema_owner NOLOGIN NOSUPERUSER NOBYPASSRLS; END IF; END $$",
  );
  const reader = await admin.query("SELECT 1 FROM pg_roles WHERE rolname='pqe_reader'");
  if (!reader.rowCount) {
    if (!/^[a-f0-9]+$/u.test(owner.readerPassword)) {
      throw new Error("INVALID_GENERATED_CREDENTIAL");
    }
    await admin.query(
      `CREATE ROLE pqe_reader LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD '${owner.readerPassword}'`,
    );
  }
  await admin.query("ALTER ROLE pqe_reader SET default_transaction_read_only = on");
  await admin.query("ALTER ROLE pqe_reader SET statement_timeout = '1500ms'");
  await admin.query("ALTER ROLE pqe_reader SET idle_in_transaction_session_timeout = '1500ms'");
  await admin.query("ALTER ROLE pqe_reader SET transaction_timeout = '2500ms'");
  await admin.query("REVOKE ALL ON DATABASE pqe_local_test FROM PUBLIC");
  await admin.query("GRANT CONNECT ON DATABASE pqe_local_test TO pqe_reader");
} finally {
  await admin.end();
}
const seed = new Client({ ...connection, database });
await seed.connect();
try {
  const existingMarker = await seed.query("SELECT to_regclass('pqe.ownership') AS relation");
  if (existingMarker.rows[0]?.relation) {
    const owned = await seed.query(
      "SELECT cluster_id::text AS id FROM pqe.ownership WHERE singleton",
    );
    if (owned.rows[0]?.id !== owner.clusterId) {
      throw new Error("REFUSING_FOREIGN_DATABASE");
    }
  }
  await seed.query("BEGIN");
  await seed.query("SELECT pg_advisory_xact_lock(782103, 1)");
  await seed.query(await readFile("infra/postgres-schema.sql", "utf8"));
  const marker = await seed.query(
    "SELECT cluster_id::text AS id FROM pqe.ownership WHERE singleton",
  );
  if (marker.rowCount && marker.rows[0]?.id !== owner.clusterId) {
    throw new Error("REFUSING_FOREIGN_DATABASE");
  }
  await seed.query("INSERT INTO pqe.ownership VALUES (true,$1,1) ON CONFLICT DO NOTHING", [
    owner.clusterId,
  ]);
  for (const scope of [fixtureScopeA, fixtureScopeB]) {
    for (const [index, product] of fixtureProducts.entries()) {
      await seed.query(
        "INSERT INTO pqe.catalog_product_cards (tenant_id,price_list_id,id,category_id,name,price_minor,currency,image_url,created_at,published) VALUES ($1,$2,$3,'chairs',$4,$5,$6,NULL,'2026-10-25T12:00:00Z'::timestamptz - $7::integer * interval '1 second',true) ON CONFLICT DO NOTHING",
        [
          scope.tenantId,
          scope.priceListId,
          product.id,
          scope === fixtureScopeB ? `Tenant B ${product.name}` : product.name,
          scope === fixtureScopeB
            ? String(BigInt(product.priceMinor) + 10_000n)
            : product.priceMinor,
          scope.currency,
          index,
        ],
      );
    }
    await seed.query(
      "INSERT INTO pqe.delivery_contexts VALUES ($1,$2,$3,$4,'demo-home','1',$5) ON CONFLICT DO NOTHING",
      [
        scope.tenantId,
        scope.principalId,
        scope.priceListId,
        scope.currency,
        scope === fixtureScopeB ? "fixture-destination-b-private" : "fixture-destination-private",
      ],
    );
  }
  await seed.query(
    "INSERT INTO pqe.catalog_product_cards SELECT tenant_id,'wholesale',id,category_id,'Wholesale ' || name,price_minor-1000,currency,image_url,created_at,published FROM pqe.catalog_product_cards WHERE tenant_id=$1 AND price_list_id='retail' ON CONFLICT DO NOTHING",
    [fixtureScopeA.tenantId],
  );
  await seed.query(
    "INSERT INTO pqe.catalog_product_cards VALUES ($1,'retail','00000000-0000-4000-8000-000000000019','private-chairs','Tenant B exclusive',33000,'GEL',NULL,now(),true) ON CONFLICT DO NOTHING",
    [fixtureScopeB.tenantId],
  );
  await seed.query(
    "INSERT INTO pqe.catalog_product_cards VALUES ($1,'retail','00000000-0000-4000-8000-000000000099','chairs','Unpublished card',11000,'GEL',NULL,now(),false) ON CONFLICT DO NOTHING",
    [fixtureScopeA.tenantId],
  );
  await seed.query(
    "INSERT INTO pqe.catalog_product_cards VALUES ($1,'retail','00000000-0000-4000-8000-000000000066','chairs','USD-only card',9900,'USD',NULL,now(),true) ON CONFLICT DO NOTHING",
    [fixtureScopeA.tenantId],
  );
  await seed.query("COMMIT");
  const version = await seed.query("SELECT version() AS version");
  await writeFile(
    readerFile,
    JSON.stringify(
      {
        host: owner.host,
        port,
        database,
        user: "pqe_reader",
        password: owner.readerPassword,
        clusterId: owner.clusterId,
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
  process.stdout.write(
    `[pqe] isolated test DB ready: 127.0.0.1:${port}/${database}; reader=pqe_reader; ${version.rows[0]?.version.split(" on ")[0]}; two tenants seeded\n`,
  );
} catch (error) {
  await seed.query("ROLLBACK").catch(() => {});
  throw error;
} finally {
  await seed.end();
}
