import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  m5QualificationSet,
  m5DockerTarget,
  qualificationDockerArguments,
  parseReferenceDockerHost,
  qualificationFencerTarget,
  executeQualificationFile,
  isCiComponentMode,
  ciReferenceNodeImage,
} from "../../scripts/qualification/docker-host.mjs";
import { assertCiControlBootstrap } from "../../tests/pro/bootstrap-control-ci.mjs";
import {
  guardM5ProfilePath,
  parseM5ProfileSeal,
} from "../../scripts/qualification/m5-profile-seal.mjs";
import {
  localPostgresTarget,
  guardLocalPostgresPath,
} from "../../src/catalog/infrastructure/local-postgres-target.ts";

const environment = Object.freeze({ PQE_PRO_QUALIFICATION_SET: m5QualificationSet });
const projectRoot = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const isM5Workspace = projectRoot === "/Users/Vacho_Aivazov/Documents/pqe";
const previous = process.env.PQE_PRO_QUALIFICATION_SET;
before(() => {
  process.env.PQE_PRO_QUALIFICATION_SET = m5QualificationSet;
});
after(() => {
  if (previous === undefined) {
    delete process.env.PQE_PRO_QUALIFICATION_SET;
  } else {
    process.env.PQE_PRO_QUALIFICATION_SET = previous;
  }
});
const host = Object.freeze({
  ID: m5DockerTarget.runtimeId,
  Name: "colima-pqe-pro",
  OperatingSystem: "Ubuntu 24.04.4 LTS",
  Architecture: "aarch64",
  NCPU: 8,
  MemTotal: 8308129792,
  ServerVersion: "29.2.1",
  DockerRootDir: "/var/lib/docker",
  Driver: "overlayfs",
});

test("M5 transport binds daemon operations to the approved socket and the builder to its context", () => {
  assert.deepEqual(qualificationDockerArguments(["inspect", "a".repeat(64)], environment), [
    "--host",
    m5DockerTarget.endpoint,
    "inspect",
    "a".repeat(64),
  ]);
  assert.deepEqual(
    qualificationDockerArguments(["--host", m5DockerTarget.endpoint, "info"], environment),
    ["--host", m5DockerTarget.endpoint, "info"],
  );
  for (const command of [
    ["context", "show"],
    ["buildx", "inspect", m5DockerTarget.context],
    ["build", "--builder", m5DockerTarget.context, "--network", "none", "approved-context"],
  ]) {
    assert.deepEqual(qualificationDockerArguments(command, environment), [
      "--context",
      m5DockerTarget.context,
      ...command,
    ]);
  }
  assert.deepEqual(qualificationFencerTarget(environment), {
    endpoint: m5DockerTarget.endpoint,
    runtimeId: m5DockerTarget.runtimeId,
  });
});

test("transport preserves workspace selection boundaries and refuses conflicting targets and ambient overrides", () => {
  for (const selected of [
    undefined,
    "component",
    "candidate-20261104-rc11",
    "candidate-20261112-m5-rc13",
  ]) {
    const selection = { PQE_PRO_QUALIFICATION_SET: selected };
    if (isM5Workspace) {
      assert.throws(
        () => qualificationDockerArguments(["info"], selection),
        /M5_DOCKER_EXPLICIT_TARGET_REQUIRED/u,
      );
    } else {
      assert.deepEqual(qualificationDockerArguments(["info"], selection), ["info"]);
    }
  }
  for (const args of [
    [],
    ["--host", "unix:///tmp/foreign.sock", "info"],
    ["--context", "foreign", "info"],
    ["-Htcp://foreign", "info"],
  ]) {
    assert.throws(
      () => qualificationDockerArguments(args, environment),
      /M5_DOCKER_EXPLICIT_TARGET_CONFLICT/u,
    );
  }
  for (const name of [
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "DOCKER_TLS_VERIFY",
    "DOCKER_CERT_PATH",
    "DOCKER_CONFIG",
    "DOCKER_TLS",
    "DOCKER_API_VERSION",
    "DOCKER_DEFAULT_PLATFORM",
    "DOCKER_CUSTOM_HEADERS",
    "BUILDX_BUILDER",
    "BUILDX_CONFIG",
    "BUILDKIT_HOST",
  ]) {
    for (const value of ["foreign", ""]) {
      assert.throws(
        () => qualificationDockerArguments(["info"], { ...environment, [name]: value }),
        /AMBIENT_DOCKER_OVERRIDE/u,
      );
    }
  }
});

test("the approved Colima host is accepted only with its exact physical identity and resource envelope", () => {
  if (process.platform === "darwin" && process.arch === "arm64") {
    assert.equal(parseReferenceDockerHost(m5DockerTarget.endpoint, host, environment).ID, host.ID);
  } else {
    assert.throws(
      () => parseReferenceDockerHost(m5DockerTarget.endpoint, host, environment),
      /M5_DOCKER_REFERENCE_HOST_MISMATCH/u,
    );
  }
  const changes = {
    ID: "foreign-daemon",
    Name: "colima",
    OperatingSystem: "Docker Desktop",
    Architecture: "x86_64",
    NCPU: 9,
    MemTotal: 8308195329,
    ServerVersion: "29.2.2",
    DockerRootDir: "/foreign",
    Driver: "overlay2",
  };
  for (const [key, value] of Object.entries(changes)) {
    assert.throws(
      () =>
        parseReferenceDockerHost(m5DockerTarget.endpoint, { ...host, [key]: value }, environment),
      /M5_DOCKER_REFERENCE_HOST_MISMATCH/u,
    );
  }

  // Image manifests keep the value recorded under the earlier host OS. Current boots vary by single
  // pages around the later value; a differently sized VM differs by 1 MiB under either.
  for (const MemTotal of [8306868223, 8306868225, 8307081216, 8308064255, 8309178368]) {
    assert.throws(
      () => parseReferenceDockerHost(m5DockerTarget.endpoint, { ...host, MemTotal }, environment),
      /M5_DOCKER_REFERENCE_HOST_MISMATCH/u,
    );
  }

  if (process.platform === "darwin" && process.arch === "arm64") {
    for (const MemTotal of [8306868224, 8308064256, 8308125696, 8308133888, 8308195328]) {
      assert.equal(
        parseReferenceDockerHost(m5DockerTarget.endpoint, { ...host, MemTotal }, environment)
          .MemTotal,
        MemTotal,
      );
    }
  }

  for (const endpoint of [
    "unix:///tmp/foreign.sock",
    "tcp://127.0.0.1:2375",
    "unix:///tmp/control\u0000.sock",
  ]) {
    assert.throws(() => parseReferenceDockerHost(endpoint, host, environment));
  }
});

test("per-command environments cannot redirect the Docker client through a foreign configuration", () => {
  for (const name of ["DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_HOST", "BUILDX_BUILDER"]) {
    assert.throws(
      () =>
        executeQualificationFile("docker", ["info"], {
          env: { [name]: "must-be-rejected-before-process-start" },
        }),
      /AMBIENT_DOCKER_OVERRIDE/u,
    );
  }
});

test("the retained Docker Desktop host branch never admits a generic Linux daemon", () => {
  assert.equal(
    parseReferenceDockerHost(
      "unix:///tmp/desktop.sock",
      { ...host, OperatingSystem: "Docker Desktop" },
      {},
    ).OperatingSystem,
    "Docker Desktop",
  );
  assert.throws(
    () => parseReferenceDockerHost(m5DockerTarget.endpoint, host, {}),
    /QUALIFICATION_DOCKER_HOST_MATRIX/u,
  );
});

test("the CI host mode admits only a GitHub-hosted Linux Docker Engine for component profiles", () => {
  const ci = {
    PQE_PRO_DOCKER_HOST: "github-actions",
    GITHUB_ACTIONS: "true",
    PQE_PRO_QUALIFICATION_SET: "component",
  };
  const runner = { ...host, OperatingSystem: "Ubuntu 24.04.3 LTS" };
  const socket = "unix:///var/run/docker.sock";
  if (process.platform === "linux") {
    assert.equal(
      parseReferenceDockerHost(socket, runner, ci).OperatingSystem,
      runner.OperatingSystem,
    );
  } else {
    assert.throws(() => parseReferenceDockerHost(socket, runner, ci), /CI_DOCKER_HOST_MISMATCH/u);
  }
  // Each condition is required; none falls back to another branch.
  for (const environment of [
    { ...ci, PQE_PRO_DOCKER_HOST: "yes" },
    { ...ci, GITHUB_ACTIONS: undefined },
    { ...ci, PQE_PRO_QUALIFICATION_SET: undefined },
    { ...ci, PQE_PRO_QUALIFICATION_SET: "candidate-20261104-rc11" },
  ]) {
    assert.throws(
      () => parseReferenceDockerHost(socket, runner, environment),
      /CI_DOCKER_HOST_MISMATCH/u,
    );
  }
  assert.throws(
    () => parseReferenceDockerHost("unix:///tmp/other.sock", runner, ci),
    /CI_DOCKER_HOST_MISMATCH/u,
  );
  assert.throws(
    () => parseReferenceDockerHost(socket, { ...runner, OperatingSystem: "Docker Desktop" }, ci),
    /CI_DOCKER_HOST_MISMATCH/u,
  );
  // The M5 reference set never reaches the CI branch.
  assert.throws(
    () =>
      parseReferenceDockerHost(socket, runner, {
        ...ci,
        PQE_PRO_QUALIFICATION_SET: m5QualificationSet,
      }),
    /M5_DOCKER_REFERENCE_HOST_MISMATCH/u,
  );
});

test("the CI component mode, its Node image and its control bootstrap are refused off a GitHub Linux runner", () => {
  const ci = {
    PQE_PRO_DOCKER_HOST: "github-actions",
    GITHUB_ACTIONS: "true",
    PQE_PRO_QUALIFICATION_SET: "component",
  };
  const image = `sha256:${"a".repeat(64)}`;
  const onLinux = process.platform === "linux";
  assert.equal(isCiComponentMode(ci), onLinux);
  for (const environment of [
    { ...ci, PQE_PRO_DOCKER_HOST: undefined },
    { ...ci, PQE_PRO_DOCKER_HOST: "yes" },
    { ...ci, GITHUB_ACTIONS: undefined },
    { ...ci, PQE_PRO_QUALIFICATION_SET: undefined },
    { ...ci, PQE_PRO_QUALIFICATION_SET: m5QualificationSet },
  ]) {
    assert.equal(isCiComponentMode(environment), false);
    assert.throws(() => assertCiControlBootstrap(environment), /OUTSIDE_CI_COMPONENT_MODE/u);
    assert.throws(
      () => ciReferenceNodeImage({ ...environment, PQE_PRO_CI_NODE_IMAGE: image }),
      /CI_NODE_IMAGE_OUTSIDE_CI_COMPONENT_MODE/u,
    );
  }
  // Unset, the recorded reference image stays in force everywhere.
  assert.equal(ciReferenceNodeImage(ci), undefined);
  assert.equal(ciReferenceNodeImage({}), undefined);
  if (onLinux) {
    assert.doesNotThrow(() => assertCiControlBootstrap(ci));
    assert.equal(ciReferenceNodeImage({ ...ci, PQE_PRO_CI_NODE_IMAGE: image }), image);
    for (const malformed of ["node:24.16.0", `sha256:${"A".repeat(64)}`, "sha256:abc"]) {
      assert.throws(
        () => ciReferenceNodeImage({ ...ci, PQE_PRO_CI_NODE_IMAGE: malformed }),
        /CI_NODE_IMAGE_OUTSIDE_CI_COMPONENT_MODE/u,
      );
    }
  } else {
    assert.throws(() => assertCiControlBootstrap(ci), /OUTSIDE_CI_COMPONENT_MODE/u);
    assert.throws(
      () => ciReferenceNodeImage({ ...ci, PQE_PRO_CI_NODE_IMAGE: image }),
      /CI_NODE_IMAGE_OUTSIDE_CI_COMPONENT_MODE/u,
    );
  }
});

test("fresh M5 native PostgreSQL requires explicit selection and cannot traverse into copied or arbitrary state", async () => {
  if (!isM5Workspace) {
    assert.throws(() => localPostgresTarget(environment), /M5_LEGACY_PROJECT_ROOT_MISMATCH/u);
    assert.deepEqual(localPostgresTarget({}), {
      directory: join(projectRoot, ".runtime/postgres"),
    });
    return;
  }

  const target = localPostgresTarget(environment);
  assert.equal(target.clusterId, "7f1aed59-2b46-435b-a294-04f41829928f");
  assert.equal(target.nativeVersion, "17.6");
  assert.equal(
    target.directory,
    "/Users/Vacho_Aivazov/Documents/pqe/.runtime/candidate-20261112-m5-rc12/legacy-postgres",
  );
  for (const selected of [
    undefined,
    "component",
    "candidate-20261104-rc11",
    "candidate-20261112-m5-rc13",
  ]) {
    assert.throws(
      () => localPostgresTarget({ PQE_PRO_QUALIFICATION_SET: selected }),
      /M5_LEGACY_EXPLICIT_TARGET_REQUIRED/u,
    );
  }
  for (const name of [
    "DATABASE_URL",
    "PGHOST",
    "PGPORT",
    "PGDATABASE",
    "PGUSER",
    "PGPASSWORD",
    "PGSERVICE",
    "PGSERVICEFILE",
    "PGOPTIONS",
  ]) {
    assert.throws(
      () => localPostgresTarget({ ...environment, [name]: "foreign" }),
      /AMBIENT_DATABASE_OVERRIDE/u,
    );
  }
  await assert.rejects(
    guardLocalPostgresPath(target, join(target.directory, "..", "owner.json")),
    /PATH_OUTSIDE_TARGET/u,
  );
  await assert.rejects(
    guardLocalPostgresPath(
      { ...target, clusterId: "foreign" },
      join(target.directory, "owner.json"),
    ),
    /TARGET_CHANGED/u,
  );
  await assert.rejects(
    guardM5ProfilePath(
      "pg17",
      "/Users/Vacho_Aivazov/Documents/pqe/.runtime/candidate-20261104-rc11/profiles/pg17/manifest.json",
    ),
    /PATH_OUTSIDE_TARGET/u,
  );
  await assert.rejects(
    guardM5ProfilePath("foreign", "/tmp/manifest.json"),
    /EXPLICIT_TARGET_REQUIRED/u,
  );
});

function sealFixture() {
  const serverId = "63c1277c-1f94-4ef6-a733-6563105a1111";
  return {
    version: 1,
    qualificationSet: m5QualificationSet,
    runtimeId: m5DockerTarget.runtimeId,
    endpoint: m5DockerTarget.endpoint,
    profile: "pg17",
    serverId,
    containerId: "a".repeat(64),
    imageId: `sha256:${"b".repeat(64)}`,
    imageReference:
      "postgres@sha256:b8faeff7712663c2773a190181e1246e37e364b887611c04658c28b44e2408fe",
    port: 59832,
    postgresVersion: 170011,
    systemIdentifier: "123456789",
    serverCertificateSha256: "c".repeat(64),
    caCertificateSha256: "d".repeat(64),
    volumes: ["data", "tls"].map((suffix) => ({
      Name: `pqe-pro-pg17-${serverId}-${suffix}`,
      Driver: "local",
      Mountpoint: `/var/lib/docker/volumes/pqe-pro-pg17-${serverId}-${suffix}/_data`,
      CreatedAt: "2026-11-12T00:00:00Z",
      Labels: {
        "org.pqe.project": "progressive-query-engine",
        "org.pqe.profile": "pg17",
        "org.pqe.identity": serverId,
        "org.pqe.qualification_set": m5QualificationSet,
      },
    })),
  };
}

test("physical seals reject copied identities, wrong versions, unknown fields and foreign volumes", () => {
  const seal = sealFixture();
  assert.equal(parseM5ProfileSeal("pg17", seal).containerId, seal.containerId);
  for (const change of [
    { runtimeId: "old-daemon" },
    { serverId: "726983b8-774f-4451-a013-a16f6feff014" },
    { qualificationSet: "candidate-20261104-rc11" },
    { port: 59732 },
    { postgresVersion: 170012 },
    { profile: "pg18" },
    { imageReference: "postgres:17" },
    { systemIdentifier: "" },
    { serverCertificateSha256: "" },
    { ignored: true },
    { volumes: seal.volumes.slice(1) },
    { volumes: seal.volumes.map((value) => ({ ...value, Mountpoint: "/foreign" })) },
    {
      volumes: seal.volumes.map((value) => ({
        ...value,
        Labels: { ...value.Labels, "org.pqe.qualification_set": "old" },
      })),
    },
  ]) {
    assert.throws(() => parseM5ProfileSeal("pg17", { ...seal, ...change }));
  }
});

test("rc12 profile parsing preserves fixed resources and rejects a copied rc11 manifest before I/O", async () => {
  const url = new URL("../pro/profiles.mjs", import.meta.url).href;
  const source = `const p = await import(${JSON.stringify(url)}); const target = p.profileTarget('pg17');
    const good = {version:1,project:'progressive-query-engine',name:'pg17',id:target.id,
      containerId:'a'.repeat(64),image:target.image,port:target.port,database:target.database,
      directory:target.directory,qualificationSet:p.qualificationSet,ownerPassword:'b'.repeat(48),readerPassword:'c'.repeat(48)};
    p.parseProfileManifest('pg17',good);
    let refused=false; try {p.parseProfileManifest('pg17',{...good,id:'726983b8-774f-4451-a013-a16f6feff014',port:59732});} catch {refused=true;}
    process.stdout.write(JSON.stringify({refused,ports:['pg17','pg18','control'].map(n=>p.profileTarget(n).port),
      resources:p.profileResources('control'),settings:p.profileSettings('control')}));`;
  const result = await promisify(execFile)(
    process.execPath,
    ["--input-type=module", "-e", source],
    { env: { ...process.env, ...environment }, timeout: 5000, maxBuffer: 8192 },
  );
  assert.equal(result.stderr, "");
  const observed = JSON.parse(result.stdout);
  assert.equal(observed.refused, true);
  assert.deepEqual(observed.ports, [59832, 60832, 61832]);
  assert.equal(observed.resources.Memory, 536870912);
  assert.equal(observed.resources.MemorySwap, 1073741824);
  assert.equal(observed.resources.NanoCpus, 2000000000);
  assert.equal(observed.settings.walSyncMethod, "fdatasync");
  assert.equal(observed.settings.walInitZero, "on");
  assert.equal(observed.settings.walRecycle, "on");
});
