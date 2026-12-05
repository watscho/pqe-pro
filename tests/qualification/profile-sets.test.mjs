import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { m5DockerTarget } from "../../scripts/qualification/docker-host.mjs";
import { referenceBrowser } from "../../scripts/qualification/reference-browser-contract.ts";
import { skipWithoutReferenceEvidence } from "./reference-evidence.mjs";

const execute = promisify(execFile);
const moduleUrl = new URL("../pro/profiles.mjs", import.meta.url).href;
const source = `const profile = await import(${JSON.stringify(moduleUrl)}); process.stdout.write(profile.qualificationSet);`;

async function inspectNamespace(namespace, overrides = {}, program = source) {
  const environment = { ...process.env, PQE_PRO_QUALIFICATION_SET: namespace };
  for (const key of ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"]) {
    delete environment[key];
  }
  return await execute(process.execPath, ["--input-type=module", "-e", program], {
    env: { ...environment, ...overrides },
    timeout: 5000,
    maxBuffer: 65536,
  });
}

void test("qualification profile import rejects arbitrary namespaces before database or ownership I/O", async () => {
  for (const namespace of [
    "__proto__",
    "constructor",
    "../candidate-20261027",
    "candidate-20261028",
    "candidate-20261027-rc4",
    "candidate-20261028-rc5",
    "candidate-20261029-rc8",
    "candidate-20261027-rc2/pg17",
    "candidate-20261027-rc3/pg17",
    "candidate-20261028-rc4/pg17",
    "candidate-20261029-rc5/pg17",
    "candidate-20261029-rc6/pg17",
    "candidate-20261029-rc7/pg17",
    "candidate-20261031-rc8/pg17",
    "candidate-20261101-rc9/pg17",
    "candidate-20261104-rc10/pg17",
    "candidate-20261104-rc11/pg17",
    "candidate-20261112-m5-rc12/pg17",
    "candidate-20261112-m5-rc13",
    "candidate-20261104-rc12",
    "candidate-20261101-rc10",
    "postgres://unowned-host/database",
  ]) {
    await assert.rejects(inspectNamespace(namespace), /UNKNOWN_OWNED_PRO_QUALIFICATION_SET/u);
  }
});

void test("active and retained qualification namespace selections remain explicit and distinct", async () => {
  const namespaces = [
    "component",
    "candidate-20261026",
    "candidate-20261027",
    "candidate-20261027-rc1",
    "candidate-20261027-rc2",
    "candidate-20261027-rc3",
    "candidate-20261028-rc4",
    "candidate-20261029-rc5",
    "candidate-20261029-rc6",
    "candidate-20261029-rc7",
    "candidate-20261031-rc8",
    "candidate-20261101-rc9",
    "candidate-20261104-rc10",
    "candidate-20261104-rc11",
    "candidate-20261112-m5-rc12",
  ];
  const observed = [];
  for (const namespace of namespaces) {
    const result = await inspectNamespace(namespace);
    assert.equal(result.stderr, "");
    observed.push(result.stdout);
  }
  assert.deepEqual(observed, namespaces);
});

void test("an allowed qualification namespace still refuses remote Docker overrides", async () => {
  for (const namespace of [
    "candidate-20261027-rc2",
    "candidate-20261027-rc3",
    "candidate-20261028-rc4",
    "candidate-20261029-rc5",
    "candidate-20261029-rc6",
    "candidate-20261029-rc7",
    "candidate-20261031-rc8",
    "candidate-20261101-rc9",
    "candidate-20261104-rc10",
    "candidate-20261104-rc11",
    "candidate-20261112-m5-rc12",
  ]) {
    for (const key of ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"]) {
      await assert.rejects(
        inspectNamespace(namespace, { [key]: "unowned-override" }),
        /PRO_PROFILE_AMBIENT_DOCKER_OVERRIDE/u,
      );
    }
  }
});

void test("every allowed namespace has fixed distinct project roots and physical server ports", async () => {
  const project = fileURLToPath(new URL("../../", import.meta.url));
  const sets = [
    ["component", ".runtime/profiles", [56432, 57432, 58432]],
    ["candidate-20261026", ".runtime/candidate-20261026/profiles", [56532, 57532, 58532]],
    ["candidate-20261027", ".runtime/candidate-20261027/profiles", [56632, 57632, 58632]],
    ["candidate-20261027-rc1", ".runtime/candidate-20261027-rc1/profiles", [56732, 57732, 58732]],
    ["candidate-20261027-rc2", ".runtime/candidate-20261027-rc2/profiles", [56832, 57832, 58832]],
    ["candidate-20261027-rc3", ".runtime/candidate-20261027-rc3/profiles", [56932, 57932, 58932]],
    ["candidate-20261028-rc4", ".runtime/candidate-20261028-rc4/profiles", [57032, 58032, 59032]],
    ["candidate-20261029-rc5", ".runtime/candidate-20261029-rc5/profiles", [57132, 58132, 59132]],
    ["candidate-20261029-rc6", ".runtime/candidate-20261029-rc6/profiles", [57232, 58232, 59232]],
    ["candidate-20261029-rc7", ".runtime/candidate-20261029-rc7/profiles", [57332, 58332, 59332]],
    ["candidate-20261031-rc8", ".runtime/candidate-20261031-rc8/profiles", [59432, 60432, 61432]],
    ["candidate-20261101-rc9", ".runtime/candidate-20261101-rc9/profiles", [59532, 60532, 61532]],
    ["candidate-20261104-rc10", ".runtime/candidate-20261104-rc10/profiles", [59632, 60632, 61632]],
    ["candidate-20261104-rc11", ".runtime/candidate-20261104-rc11/profiles", [59732, 60732, 61732]],
    [
      "candidate-20261112-m5-rc12",
      ".runtime/candidate-20261112-m5-rc12/profiles",
      [59832, 60832, 61832],
    ],
  ];
  const program = `const profile = await import(${JSON.stringify(moduleUrl)}); process.stdout.write(JSON.stringify(["pg17","pg18","control"].map(name=>profile.profileTarget(name))));`;
  const allPorts = new Set();
  const allDirectories = new Set();
  for (const [namespace, root, ports] of sets) {
    const result = await inspectNamespace(namespace, {}, program);
    assert.equal(result.stderr, "");
    const targets = JSON.parse(result.stdout);
    assert.deepEqual(
      targets.map((target) => target.port),
      ports,
    );
    assert.deepEqual(
      targets.map((target) => target.name),
      ["pg17", "pg18", "control"],
    );
    for (const target of targets) {
      assert.equal(target.qualificationSet, namespace);
      assert.equal(target.directory, resolve(project, root, target.name));
      assert.equal(
        target.database,
        target.name === "control" ? "pqe_pro_control" : "pqe_pro_source",
      );
      assert.equal(allPorts.has(target.port), false);
      assert.equal(allDirectories.has(target.directory), false);
      allPorts.add(target.port);
      allDirectories.add(target.directory);
    }
  }
});

void test("the CI port contract matches the same immutable profile targets used by the watchdog", async () => {
  const contract = JSON.parse(
    await readFile(new URL("../../ops/ci/runner-contract.json", import.meta.url), "utf8"),
  );
  const program = `const profile = await import(${JSON.stringify(moduleUrl)}); process.stdout.write(JSON.stringify(["pg17","pg18","control"].map(name=>profile.profileTarget(name).port)));`;
  const result = await inspectNamespace("candidate-20261112-m5-rc12", {}, program);
  assert.equal(contract.profile, "pqe-dedicated-macos-arm64-colima-m5-rc12");
  assert.equal(contract.qualificationSet, "candidate-20261112-m5-rc12");
  assert.deepEqual(JSON.parse(result.stdout), contract.qualificationPorts);
  assert.deepEqual(contract.dockerHost, m5DockerTarget);
  assert.deepEqual(contract.referenceBrowser, referenceBrowser);
  assert.deepEqual(contract.requiredBrowsers, [referenceBrowser.label, "project-cached WebKit"]);

  const workflow = await readFile(
    new URL("../../.github/workflows/pqe-qualification.yml", import.meta.url),
    "utf8",
  );
  assert.match(workflow, /^ {6}PQE_PRO_QUALIFICATION_SET: candidate-20261112-m5-rc12$/mu);
});

const rc3Ids = Object.freeze({
  pg17: "bdece5a2-e2e0-4afa-91c3-8d5b130d36ab",
  pg18: "f804dae2-d91d-4d12-850f-deeb2ec504c3",
  control: "b9402f14-504e-4013-89da-39b9e2be1c8f",
});
const rc4Ids = Object.freeze({
  pg17: "9899539e-60c9-4c42-974b-500716433234",
  pg18: "fe6c505c-da7e-4151-853b-1424a2b6f42c",
  control: "caff24ca-5c4c-4302-9937-64ce1a1111a6",
});
const rc5Ids = Object.freeze({
  pg17: "87d0d278-bd7f-4ee7-9a40-f6995daba970",
  pg18: "a968cbdc-0cc1-4fb8-a21e-77cc6a5b4c25",
  control: "d4996d6b-b08f-4d8f-ab6c-fef9330c7e70",
});

const rc6Ids = Object.freeze({
  pg17: "70a8e44a-9458-46c5-8182-f179a3bac654",
  pg18: "2e8a0f2f-4f7d-4673-996b-5bf59aaa304e",
  control: "338fb0e9-847c-4c9e-8bca-97d55cd102f6",
});

void test("allowed qualification sets preserve their exact control resources and settings", async () => {
  const program = `
    const assert = (await import("node:assert/strict")).default;
    const profile = await import(${JSON.stringify(moduleUrl)});
    const observed = ["pg17", "pg18", "control"].map(name => {
      const resources = profile.profileResources(name);
      const parsed = profile.parseProfileResources(name, {...resources, PortBindings: {}});
      const settings = profile.profileSettings(name);
      assert.deepEqual(profile.parseProfileSettings(name, {...settings, database: "identity"}), settings);
      assert.equal(Object.isFrozen(settings), true);
      assert.throws(() => profile.parseProfileSettings(name, {...settings, fsync: "off"}), /PRO_PROFILE_DURABILITY_GUARD/);
      const foreignMethod = settings.walSyncMethod === "fdatasync" ? "open_datasync" : "fdatasync";
      assert.throws(() => profile.parseProfileSettings(name, {...settings, walSyncMethod: foreignMethod}), /PRO_PROFILE_DURABILITY_GUARD/);
      assert.deepEqual(parsed, resources);
      assert.equal(Object.isFrozen(resources), true);
      assert.equal(Object.isFrozen(parsed), true);
      assert.throws(() => profile.parseProfileResources(name, {...resources, NanoCpus: 3000000000}), /PRO_PROFILE_RESOURCE_GUARD/);
      assert.throws(() => profile.parseProfileResources(name, {...resources, Memory: 1}), /PRO_PROFILE_RESOURCE_GUARD/);
      assert.throws(() => profile.parseProfileSettings(name, {...settings, walInitZero: settings.walInitZero === "on" ? "off" : "on"}), /PRO_PROFILE_DURABILITY_GUARD/);
      assert.throws(() => profile.parseProfileSettings(name, {...settings, walRecycle: settings.walRecycle === "on" ? "off" : "on"}), /PRO_PROFILE_DURABILITY_GUARD/);
      return {name, cpu: resources.NanoCpus, memory: resources.Memory, method: settings.walSyncMethod, initZero: settings.walInitZero, recycle: settings.walRecycle, shared: settings.sharedBuffers, wal: settings.walBuffers, io: settings.trackIoTiming, walIo: settings.trackWalIoTiming, delay: settings.commitDelayUs, siblings: settings.commitSiblings};
    });
    for (const name of ["__proto__", "constructor", "unowned", "../control"]) {
      assert.throws(() => profile.profileResources(name), /UNKNOWN_PRO_PROFILE/);
      assert.throws(() => profile.parseProfileResources(name, {}), /UNKNOWN_PRO_PROFILE/);
      assert.throws(() => profile.profileSettings(name), /UNKNOWN_PRO_PROFILE/);
      assert.throws(() => profile.parseProfileSettings(name, {}), /UNKNOWN_PRO_PROFILE/);
    }
    process.stdout.write(JSON.stringify(observed));
  `;

  for (const namespace of [
    "component",
    "candidate-20261026",
    "candidate-20261027",
    "candidate-20261027-rc1",
    "candidate-20261027-rc2",
    "candidate-20261027-rc3",
    "candidate-20261028-rc4",
    "candidate-20261029-rc5",
    "candidate-20261029-rc6",
    "candidate-20261029-rc7",
    "candidate-20261031-rc8",
    "candidate-20261101-rc9",
    "candidate-20261104-rc10",
    "candidate-20261104-rc11",
    "candidate-20261112-m5-rc12",
  ]) {
    const result = await inspectNamespace(namespace, {}, program);
    assert.equal(result.stderr, "");
    const qualifiedControl =
      namespace === "candidate-20261028-rc4" ||
      namespace === "candidate-20261029-rc5" ||
      namespace === "candidate-20261029-rc6" ||
      namespace === "candidate-20261029-rc7" ||
      namespace === "candidate-20261031-rc8" ||
      namespace === "candidate-20261101-rc9" ||
      namespace === "candidate-20261104-rc10" ||
      namespace === "candidate-20261104-rc11" ||
      namespace === "candidate-20261112-m5-rc12";
    const controlMethod =
      !qualifiedControl ||
      namespace === "candidate-20261029-rc7" ||
      namespace === "candidate-20261031-rc8" ||
      namespace === "candidate-20261101-rc9" ||
      namespace === "candidate-20261104-rc10" ||
      namespace === "candidate-20261104-rc11" ||
      namespace === "candidate-20261112-m5-rc12"
        ? "fdatasync"
        : "open_datasync";

    const sparseControl =
      namespace === "candidate-20261101-rc9" || namespace === "candidate-20261104-rc10";

    assert.deepEqual(JSON.parse(result.stdout), [
      {
        name: "pg17",
        cpu: 1000000000,
        memory: 536870912,
        method: "fdatasync",
        initZero: "on",
        recycle: "on",
        shared: "32MB",
        wal: "1MB",
        io: "off",
        walIo: "off",
        delay: 0,
        siblings: 5,
      },
      {
        name: "pg18",
        cpu: 1000000000,
        memory: 536870912,
        method: "fdatasync",
        initZero: "on",
        recycle: "on",
        shared: "32MB",
        wal: "1MB",
        io: "off",
        walIo: "off",
        delay: 0,
        siblings: 5,
      },
      {
        name: "control",
        cpu: qualifiedControl ? 2000000000 : 1000000000,
        memory: 536870912,
        method: controlMethod,
        initZero: sparseControl ? "off" : "on",
        recycle: sparseControl ? "off" : "on",
        shared: "32MB",
        wal: "1MB",
        io: qualifiedControl ? "on" : "off",
        walIo: qualifiedControl ? "on" : "off",
        delay: 0,
        siblings: 5,
      },
    ]);
  }
});
const manifestProgram = `
  const profile = await import(${JSON.stringify(moduleUrl)});
  const targets = ["pg17", "pg18", "control"].map(name => profile.profileTarget(name));
  const result = targets.map(target => {
    const manifest = {
      version: 1, project: "progressive-query-engine",
      name: target.name, qualificationSet: target.qualificationSet, directory: target.directory,
      image: target.image, port: target.port, database: target.database,
      id: target.id ?? "11111111-1111-4111-8111-111111111111",
      containerId: "a".repeat(64), ownerPassword: "b".repeat(48), readerPassword: "c".repeat(48),
    };
    const parsed = profile.parseProfileManifest(target.name, manifest);
    const rejects = change => {
      try {
        profile.parseProfileManifest(target.name, {...manifest, ...change});
        return false;
      } catch {
        return true;
      }
    };
    const withoutSet = {...manifest};
    delete withoutSet.qualificationSet;
    let defaultSetAccepted = false;
    try {
      defaultSetAccepted = profile.parseProfileManifest(target.name, withoutSet).qualificationSet === "component";
    } catch {
      /* Only the historical component namespace accepts the omitted field default. */
    }
    return {
      name: target.name, expectedId: target.id ?? null, parsedId: parsed.id,
      dataMountPath: target.dataMountPath, dataDirectory: target.dataDirectory,
      wrongIdRejected: rejects({id: "22222222-2222-4222-8222-222222222222"}),
      pathRejected: rejects({directory: "/tmp/unowned-profile"}),
      portRejected: rejects({port: target.port + 1}),
      setRejected: rejects({qualificationSet: "candidate-20261027-rc4"}),
      imageRejected: rejects({image: "postgres:unowned"}),
      defaultSetAccepted,
    };
  });
  process.stdout.write(JSON.stringify(result));
`;

void test("rc3 manifest parsing binds all three approved UUIDs without profile or Docker I/O", async () => {
  const result = await inspectNamespace("candidate-20261027-rc3", {}, manifestProgram);
  assert.equal(result.stderr, "");
  const observed = JSON.parse(result.stdout);
  assert.equal(observed.length, 3);
  for (const identity of observed) {
    assert.equal(identity.expectedId, rc3Ids[identity.name]);
    assert.equal(identity.parsedId, rc3Ids[identity.name]);
    assert.equal(identity.wrongIdRejected, true);
    assert.equal(identity.pathRejected, true);
    assert.equal(identity.portRejected, true);
    assert.equal(identity.setRejected, true);
    assert.equal(identity.imageRejected, true);
    assert.equal(identity.defaultSetAccepted, false);
  }
});

void test("rc4 manifests reject retained UUIDs and foreign targets before ownership I/O", async () => {
  const result = await inspectNamespace("candidate-20261028-rc4", {}, manifestProgram);
  assert.equal(result.stderr, "");
  const observed = JSON.parse(result.stdout);
  assert.equal(observed.length, 3);
  assert.deepEqual(
    observed.map((identity) => [identity.name, identity.dataMountPath, identity.dataDirectory]),
    [
      ["pg17", "/var/lib/postgresql/data", "/var/lib/postgresql/data/pqe-data"],
      ["pg18", "/var/lib/postgresql", "/var/lib/postgresql/pqe-data"],
      ["control", "/var/lib/postgresql/data", "/var/lib/postgresql/data/pqe-data"],
    ],
  );

  for (const identity of observed) {
    assert.equal(identity.expectedId, rc4Ids[identity.name]);
    assert.equal(identity.parsedId, rc4Ids[identity.name]);
    assert.equal(identity.wrongIdRejected, true);
    assert.equal(identity.pathRejected, true);
    assert.equal(identity.portRejected, true);
    assert.equal(identity.setRejected, true);
    assert.equal(identity.imageRejected, true);
    assert.equal(identity.defaultSetAccepted, false);
  }

  const program = `
    const assert = (await import("node:assert/strict")).default;
    const {parseProfileManifest, profileTarget} = await import(${JSON.stringify(moduleUrl)});
    const retainedIds = ${JSON.stringify(rc3Ids)};
    for (const name of ["pg17", "pg18", "control"]) {
      const target = profileTarget(name);
      const manifest = {
        version: 1, project: "progressive-query-engine", name,
        qualificationSet: target.qualificationSet, directory: target.directory,
        image: target.image, port: target.port, database: target.database,
        id: retainedIds[name], containerId: "a".repeat(64),
        ownerPassword: "b".repeat(48), readerPassword: "c".repeat(48),
      };
      assert.throws(() => parseProfileManifest(name, manifest), /PRO_PROFILE_MANIFEST_GUARD/);
    }
    process.stdout.write("three retained UUIDs rejected");
  `;
  const retained = await inspectNamespace("candidate-20261028-rc4", {}, program);
  assert.equal(retained.stdout, "three retained UUIDs rejected");
  assert.equal(retained.stderr, "");
});

void test("rc5 targets match the exact human-authorized manifest and reject retained identities", async (t) => {
  const proposalUrl = new URL(
    "../../docs/evidence/pro/2026-10-29T11-09-07.254Z-control-lookup-settlement/continuation-proposal.json",
    import.meta.url,
  );
  const authorizationUrl = new URL("rc5-authorization.json", proposalUrl);
  if (skipWithoutReferenceEvidence(t, proposalUrl, authorizationUrl)) {
    return;
  }
  const bytes = await readFile(proposalUrl);
  const proposal = JSON.parse(bytes);
  const authorization = JSON.parse(await readFile(authorizationUrl, "utf8"));
  const proposalHash = createHash("sha256").update(bytes).digest("hex");
  assert.equal(proposalHash, "774f4943c9c066e68ff94cbeedda2f6dba7328a9cd1c8e34bb3822c1b12c2f9d");
  assert.equal(authorization.proposal.sha256, proposalHash);
  assert.equal(authorization.approved, true);
  assert.equal(authorization.qualificationSet, "candidate-20261029-rc5");
  assert.equal(authorization.providerUuid, "4c4077ee-12a6-44d2-9377-b34a366878c6");
  assert.equal(authorization.providerUuid, proposal.identityBinding.providerUuid);
  assert.equal(authorization.oldDebtReleaseOrJournalReset, false);
  assert.equal(authorization.oldContainerVolumeDataDeletionOrParking, false);
  assert.equal(authorization.futureProfilePermission, false);

  const program = `
    const assert = (await import("node:assert/strict")).default;
    const profile = await import(${JSON.stringify(moduleUrl)});
    const retained = [${JSON.stringify(rc3Ids)}, ${JSON.stringify(rc4Ids)}];
    const targets = ["pg17", "pg18", "control"].map(name => {
      const target = profile.profileTarget(name);
      for (const identities of retained) {
        const foreign = {
          version: 1, project: "progressive-query-engine", name,
          qualificationSet: target.qualificationSet, directory: target.directory,
          image: target.image, port: target.port, database: target.database,
          id: identities[name], containerId: "a".repeat(64),
          ownerPassword: "b".repeat(48), readerPassword: "c".repeat(48),
        };
        assert.throws(() => profile.parseProfileManifest(name, foreign), /PRO_PROFILE_MANIFEST_GUARD/);
      }
      return {
        target,
        resources: profile.profileResources(name),
        settings: profile.profileSettings(name),
      };
    });
    process.stdout.write(JSON.stringify(targets));
  `;
  const result = await inspectNamespace("candidate-20261029-rc5", {}, program);
  assert.equal(result.stderr, "");
  const observed = JSON.parse(result.stdout);
  assert.deepEqual(
    observed.map((entry) => entry.target.name),
    ["pg17", "pg18", "control"],
  );
  assert.equal(proposal.profiles.length, 3);

  for (const entry of observed) {
    const target = entry.target;
    const proposed = proposal.profiles.find((profile) => profile.name === target.name);
    assert.ok(proposed);
    assert.equal(target.id, rc5Ids[target.name]);
    assert.equal(target.id, proposed.clusterUuid);
    assert.equal(target.port, proposed.port);
    assert.equal(target.database, proposed.database);
    assert.equal(target.image, proposed.image);
    assert.equal(target.directory, resolve(proposed.directory));
    assert.equal(target.dataMountPath, proposed.dataMountPath);
    assert.equal(target.dataDirectory, proposed.pgdata);
    assert.equal(entry.resources.NanoCpus, proposed.cpu * 1000000000);
    assert.equal(entry.resources.Memory, proposed.memoryMiB * 1024 * 1024);
    assert.deepEqual(entry.settings, { ...proposed.settings, walInitZero: "on", walRecycle: "on" });
    assert.equal(proposed.containerName, `pqe-pro-${target.name}-${target.id}`);
    assert.equal(proposed.dataVolume, `${proposed.containerName}-data`);
    assert.equal(proposed.tlsVolume, `${proposed.containerName}-tls`);
  }
});

void test("rc6 targets match the exact human-authorized manifest and reject retained identities", async (t) => {
  const proposalUrl = new URL(
    "../../docs/evidence/pro/2026-10-29T16-13-29.434Z-metrics/continuation-proposal.json",
    import.meta.url,
  );
  const authorizationUrl = new URL("rc6-authorization.json", proposalUrl);
  if (skipWithoutReferenceEvidence(t, proposalUrl, authorizationUrl)) {
    return;
  }
  const bytes = await readFile(proposalUrl);
  const proposal = JSON.parse(bytes);
  const authorization = JSON.parse(await readFile(authorizationUrl, "utf8"));
  const proposalHash = createHash("sha256").update(bytes).digest("hex");
  assert.equal(proposalHash, "4f08485dde8e387fed4bf6e6912ae6be07e3b0af469e1a0c8b1b3555bbf9479f");
  assert.equal(authorization.proposal.sha256, proposalHash);
  assert.equal(authorization.approved, true);
  assert.equal(authorization.qualificationSet, "candidate-20261029-rc6");
  assert.equal(authorization.providerUuid, "fddfa57c-91b3-45ea-beb4-76f46dd13bdc");
  assert.equal(authorization.providerUuid, proposal.identityBinding.providerUuid);
  assert.equal(authorization.oldDebtReleaseOrJournalReset, false);
  assert.equal(authorization.oldContainerVolumeDataDeletionOrParking, false);
  assert.equal(authorization.futureProfilePermission, false);

  const program = `
    const assert = (await import("node:assert/strict")).default;
    const profile = await import(${JSON.stringify(moduleUrl)});
    const retained = [${JSON.stringify(rc3Ids)}, ${JSON.stringify(rc4Ids)}, ${JSON.stringify(rc5Ids)}];
    const targets = ["pg17", "pg18", "control"].map(name => {
      const target = profile.profileTarget(name);
      for (const identities of retained) {
        const foreign = {
          version: 1, project: "progressive-query-engine", name,
          qualificationSet: target.qualificationSet, directory: target.directory,
          image: target.image, port: target.port, database: target.database,
          id: identities[name], containerId: "a".repeat(64),
          ownerPassword: "b".repeat(48), readerPassword: "c".repeat(48),
        };
        assert.throws(() => profile.parseProfileManifest(name, foreign), /PRO_PROFILE_MANIFEST_GUARD/);
      }
      return {
        target,
        resources: profile.profileResources(name),
        settings: profile.profileSettings(name),
      };
    });
    process.stdout.write(JSON.stringify(targets));
  `;
  const result = await inspectNamespace("candidate-20261029-rc6", {}, program);
  assert.equal(result.stderr, "");
  const observed = JSON.parse(result.stdout);
  assert.deepEqual(
    observed.map((entry) => entry.target.name),
    ["pg17", "pg18", "control"],
  );
  assert.equal(proposal.profiles.length, 3);

  for (const entry of observed) {
    const target = entry.target;
    const proposed = proposal.profiles.find((profile) => profile.name === target.name);
    assert.ok(proposed);
    assert.equal(target.id, rc6Ids[target.name]);
    assert.equal(target.id, proposed.clusterUuid);
    assert.equal(target.port, proposed.port);
    assert.equal(target.database, proposed.database);
    assert.equal(target.image, proposed.image);
    assert.equal(target.directory, resolve(proposed.directory));
    assert.equal(target.dataMountPath, proposed.dataMountPath);
    assert.equal(target.dataDirectory, proposed.pgdata);
    assert.equal(entry.resources.NanoCpus, proposed.cpu * 1000000000);
    assert.equal(entry.resources.Memory, proposed.memoryMiB * 1024 * 1024);
    assert.deepEqual(entry.settings, { ...proposed.settings, walInitZero: "on", walRecycle: "on" });
    assert.equal(proposed.containerName, `pqe-pro-${target.name}-${target.id}`);
    assert.equal(proposed.dataVolume, `${proposed.containerName}-data`);
    assert.equal(proposed.tlsVolume, `${proposed.containerName}-tls`);
  }
});

void test("current bootstrap and restore watchdog refuse every retained set before mutation", async () => {
  for (const namespace of [
    "component",
    "candidate-20261026",
    "candidate-20261027",
    "candidate-20261027-rc1",
    "candidate-20261027-rc2",
    "candidate-20261027-rc3",
    "candidate-20261028-rc4",
    "candidate-20261029-rc5",
    "candidate-20261029-rc6",
  ]) {
    const bootstrapUrl = new URL("../pro/bootstrap-control-v6.mjs", import.meta.url).href;
    const bootstrap = `
      const {main} = await import(${JSON.stringify(bootstrapUrl)});
      await main(["--install", "--provision-pg18-control-only"]);
    `;
    await assert.rejects(
      inspectNamespace(namespace, {}, bootstrap),
      /CONTROL_V6_EXACT_RC7_REQUIRED/u,
    );

    await assert.rejects(
      execute(process.execPath, ["tests/pro/postgres-restore-watchdog.mjs", "pg17"], {
        env: { ...process.env, PQE_PRO_QUALIFICATION_SET: namespace },
        timeout: 5000,
        maxBuffer: 65536,
      }),
      /candidate-20261029-rc7/u,
    );
  }
});

void test("rc7 native fencing receipts have a separate root and reject retained roots", async () => {
  const guardsUrl = new URL("../pro/control-v6-native-guards.ts", import.meta.url).href;
  const program = `
    const assert = (await import("node:assert/strict")).default;
    const {resolve} = await import("node:path");
    const {controlV6NativeDirectory, prepareControlV6PrivateDirectory} = await import(${JSON.stringify(guardsUrl)});
    assert.equal(controlV6NativeDirectory, resolve(".runtime/candidate-20261029-rc7/control-v6-native"));
    await assert.rejects(prepareControlV6PrivateDirectory(resolve(".runtime/control-v6-native")));
    await assert.rejects(prepareControlV6PrivateDirectory(resolve(".runtime/candidate-20261028-rc4/control-v6-native")));
    await assert.rejects(prepareControlV6PrivateDirectory(resolve(".runtime/candidate-20261029-rc5/control-v6-native")));
    await assert.rejects(prepareControlV6PrivateDirectory(resolve(".runtime/candidate-20261029-rc6/control-v6-native")));
    process.stdout.write(controlV6NativeDirectory);
  `;
  const result = await inspectNamespace("candidate-20261029-rc7", {}, program);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout, resolve(".runtime/candidate-20261029-rc7/control-v6-native"));
});

void test("retained sets keep random manifest identity compatibility without inheriting the rc3 UUID seed", async () => {
  for (const namespace of [
    "component",
    "candidate-20261026",
    "candidate-20261027",
    "candidate-20261027-rc1",
    "candidate-20261027-rc2",
  ]) {
    const result = await inspectNamespace(namespace, {}, manifestProgram);
    assert.equal(result.stderr, "");
    const observed = JSON.parse(result.stdout);
    assert.equal(observed.length, 3);
    for (const identity of observed) {
      assert.equal(identity.expectedId, null);
      assert.equal(identity.parsedId, "11111111-1111-4111-8111-111111111111");
      assert.equal(identity.wrongIdRejected, false);
      assert.equal(identity.pathRejected, true);
      assert.equal(identity.portRejected, true);
      assert.equal(identity.setRejected, true);
      assert.equal(identity.imageRejected, true);
      assert.equal(identity.defaultSetAccepted, namespace === "component");
      assert.equal(identity.dataMountPath, "/var/lib/postgresql");
      assert.equal(identity.dataDirectory, "/var/lib/postgresql/pqe-data");
    }
  }
});

void test("rc3 storage targets cover each image data-volume destination with six fixed named volumes", async () => {
  const program = `
    const profile = await import(${JSON.stringify(moduleUrl)});
    const targets = ["pg17", "pg18", "control"].map(name => profile.profileTarget(name));
    process.stdout.write(JSON.stringify({targets, immutable: targets.every(target => Object.isFrozen(target))}));
  `;
  const result = await inspectNamespace(
    "candidate-20261027-rc3",
    { PGDATA: "/tmp/unowned-data" },
    program,
  );
  assert.equal(result.stderr, "");
  const observed = JSON.parse(result.stdout);
  assert.equal(observed.immutable, true);
  assert.deepEqual(
    observed.targets.map((target) => [target.name, target.dataMountPath, target.dataDirectory]),
    [
      ["pg17", "/var/lib/postgresql/data", "/var/lib/postgresql/data/pqe-data"],
      ["pg18", "/var/lib/postgresql", "/var/lib/postgresql/pqe-data"],
      ["control", "/var/lib/postgresql/data", "/var/lib/postgresql/data/pqe-data"],
    ],
  );
  const volumes = observed.targets.flatMap((target) => {
    assert.equal(target.id, rc3Ids[target.name]);
    assert.equal(target.dataDirectory.startsWith(`${target.dataMountPath}/`), true);
    return [`pqe-pro-${target.name}-${target.id}-data`, `pqe-pro-${target.name}-${target.id}-tls`];
  });
  assert.equal(new Set(volumes).size, 6);
  assert.deepEqual(volumes, [
    "pqe-pro-pg17-bdece5a2-e2e0-4afa-91c3-8d5b130d36ab-data",
    "pqe-pro-pg17-bdece5a2-e2e0-4afa-91c3-8d5b130d36ab-tls",
    "pqe-pro-pg18-f804dae2-d91d-4d12-850f-deeb2ec504c3-data",
    "pqe-pro-pg18-f804dae2-d91d-4d12-850f-deeb2ec504c3-tls",
    "pqe-pro-control-b9402f14-504e-4013-89da-39b9e2be1c8f-data",
    "pqe-pro-control-b9402f14-504e-4013-89da-39b9e2be1c8f-tls",
  ]);
});

void test("the actual restore storage guard rejects the old PG17 parent mount and preserves exact PG18 storage", async () => {
  const guardUrl = new URL("../pro/postgres-restore-storage.mjs", import.meta.url).href;
  const watchdog = await readFile(
    new URL("../pro/postgres-restore-watchdog.mjs", import.meta.url),
    "utf8",
  );
  assert.match(watchdog, /const mounts = assertRestoreStorage\(profile, manifest, value\);/u);
  const program = `
    const assert = (await import("node:assert/strict")).default;
    const {profileTarget} = await import(${JSON.stringify(moduleUrl)});
    const {assertRestoreStorage} = await import(${JSON.stringify(guardUrl)});
    const checked = [];
    for (const name of ["pg17", "pg18"]) {
      const target = profileTarget(name);
      const manifest = {id: target.id};
      const prefix = "pqe-pro-" + name + "-" + target.id;
      const valid = {
        Config: {Env: ["POSTGRES_DB=pqe_pro_source", "PGDATA=" + target.dataDirectory]},
        Mounts: [
          {Type:"volume",Name:prefix+"-data",Destination:target.dataMountPath,RW:true},
          {Type:"volume",Name:prefix+"-tls",Destination:"/pqe-tls",RW:false},
        ],
      };
      assert.deepEqual(assertRestoreStorage(name,manifest,valid), valid.Mounts);
      // Frozen old-watchdog mount assertion: the exact two named volumes at the parent path.
      const oldGuard = mounts => assert.deepEqual(mounts,[
        {Type:"volume",Name:prefix+"-data",Destination:"/var/lib/postgresql",RW:true},
        {Type:"volume",Name:prefix+"-tls",Destination:"/pqe-tls",RW:false},
      ]);
      if (name === "pg17") {
        assert.throws(() => oldGuard(valid.Mounts), {name:"AssertionError"});
      } else {
        oldGuard(valid.Mounts);
      }
      const reject = transform => {
        const bad = structuredClone(valid);
        transform(bad);
        assert.throws(() => assertRestoreStorage(name,manifest,bad), {name:"AssertionError"});
      };
      reject(bad => { bad.Mounts[0].Destination = name === "pg17" ? "/var/lib/postgresql" : "/var/lib/postgresql/data"; });
      reject(bad => { bad.Mounts[0].Name = "foreign-data-volume"; });
      reject(bad => { bad.Mounts[1].Name = "foreign-tls-volume"; });
      reject(bad => { bad.Mounts[1].RW = true; });
      reject(bad => { bad.Mounts.push({...bad.Mounts[0],Name:"extra-volume"}); });
      reject(bad => { bad.Config.Env = ["PGDATA=/tmp/unowned-data"]; });
      reject(bad => { bad.Config.Env = []; });
      reject(bad => { bad.Config.Env.push("PGDATA="+target.dataDirectory); });
      checked.push({name,dataMountPath:target.dataMountPath,dataDirectory:target.dataDirectory,negativeCases:8,oldGuardAccepts:name==="pg18"});
    }
    process.stdout.write(JSON.stringify(checked));
  `;
  for (const namespace of [
    "candidate-20261028-rc4",
    "candidate-20261029-rc5",
    "candidate-20261029-rc6",
    "candidate-20261029-rc7",
    "candidate-20261031-rc8",
    "candidate-20261101-rc9",
    "candidate-20261104-rc10",
    "candidate-20261104-rc11",
    "candidate-20261112-m5-rc12",
  ]) {
    const result = await inspectNamespace(namespace, { PGDATA: "/tmp/untrusted" }, program);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), [
      {
        name: "pg17",
        dataMountPath: "/var/lib/postgresql/data",
        dataDirectory: "/var/lib/postgresql/data/pqe-data",
        negativeCases: 8,
        oldGuardAccepts: false,
      },
      {
        name: "pg18",
        dataMountPath: "/var/lib/postgresql",
        dataDirectory: "/var/lib/postgresql/pqe-data",
        negativeCases: 8,
        oldGuardAccepts: true,
      },
    ]);
  }
});

void test("rc7 binds the bounded overnight authorization and preserves earlier server identities", async (t) => {
  const proposalUrl = new URL(
    "../../docs/evidence/pro/2026-10-29T19-34-16.585Z-control-v6-native/continuation-proposal.json",
    import.meta.url,
  );
  const revisionUrl = new URL(
    "../../docs/evidence/pro/2026-10-29T21-44-09.250Z-performance-pg17-control-witness/buffered-wal-proposal.json",
    import.meta.url,
  );
  if (
    skipWithoutReferenceEvidence(
      t,
      proposalUrl,
      new URL("rc7-authorization.json", proposalUrl),
      revisionUrl,
      new URL("buffered-wal-authorization.json", revisionUrl),
    )
  ) {
    return;
  }
  const bytes = await readFile(proposalUrl);
  const proposal = JSON.parse(bytes);
  const authorization = JSON.parse(
    await readFile(new URL("rc7-authorization.json", proposalUrl), "utf8"),
  );
  const digest = createHash("sha256").update(bytes).digest("hex");
  assert.equal(digest, "59be37959c2ec06f2b94938172816fac6fc3e82f73c31c0897fe177ed1c9089d");
  assert.equal(authorization.authorized, true);
  assert.equal(authorization.manifestSha256, digest);
  assert.equal(authorization.oldRecordsChangedByThisAuthorization, false);
  assert.equal(proposal.qualificationSet, "candidate-20261029-rc7");
  assert.equal(proposal.identityBinding.providerUuid, "a2e270e9-c264-4a21-b479-be57a32b6ca2");

  const revisionBytes = await readFile(revisionUrl);
  const revisionDigest = createHash("sha256").update(revisionBytes).digest("hex");
  const revision = JSON.parse(revisionBytes);
  const revisionAuthorization = JSON.parse(
    await readFile(new URL("buffered-wal-authorization.json", revisionUrl), "utf8"),
  );

  assert.equal(revisionDigest, "2fd86876026a2b023a6e711442ef19b640712e551c8e2bcd32f4d46b149993f4");
  assert.equal(revisionAuthorization.proposalSha256, revisionDigest);
  assert.equal(revision.qualificationSet, proposal.qualificationSet);
  assert.equal(revision.serverId, "24dc324b-e641-4987-94a5-f220604f3967");
  assert.equal(revisionAuthorization.serverId, revision.serverId);
  assert.equal(revisionAuthorization.oldContainerId, revision.oldContainerId);
  assert.equal(revisionAuthorization.newContainerName, revision.newContainerName);
  assert.deepEqual(revision.before.ownership, { clients: 0, retained: 0, unsettled: 0 });
  assert.deepEqual(
    revision.newCommand,
    revision.oldCommand.map((value) =>
      value === "wal_sync_method=open_datasync" ? "wal_sync_method=fdatasync" : value,
    ),
  );

  const program = `
    const assert = (await import("node:assert/strict")).default;
    const profile = await import(${JSON.stringify(moduleUrl)});
    const retained = [${JSON.stringify(rc3Ids)}, ${JSON.stringify(rc4Ids)}, ${JSON.stringify(rc5Ids)}, ${JSON.stringify(rc6Ids)}];
    const targets = ["pg17", "pg18", "control"].map(name => {
      const target = profile.profileTarget(name);
      for (const identities of retained) {
        const foreign = {
          version: 1, project: "progressive-query-engine", name,
          qualificationSet: target.qualificationSet, directory: target.directory,
          image: target.image, port: target.port, database: target.database,
          id: identities[name], containerId: "a".repeat(64),
          ownerPassword: "b".repeat(48), readerPassword: "c".repeat(48),
        };
        assert.throws(() => profile.parseProfileManifest(name, foreign), /PRO_PROFILE_MANIFEST_GUARD/);
      }
      return {target, resources: profile.profileResources(name), settings: profile.profileSettings(name)};
    });
    process.stdout.write(JSON.stringify(targets));
  `;
  const result = await inspectNamespace("candidate-20261029-rc7", {}, program);
  assert.equal(result.stderr, "");
  const observed = JSON.parse(result.stdout);
  assert.equal(observed.length, 3);
  assert.equal(proposal.profiles.length, 3);
  for (const entry of observed) {
    const target = entry.target;
    const expected = proposal.profiles.find((profile) => profile.name === target.name);
    assert.ok(expected);
    assert.equal(target.id, expected.clusterUuid);
    assert.equal(target.port, expected.port);
    assert.equal(target.directory, resolve(expected.directory));
    assert.equal(target.image, expected.image);
    assert.equal(target.database, expected.database);
    assert.equal(target.dataMountPath, expected.dataMountPath);
    assert.equal(target.dataDirectory, expected.pgdata);
    assert.equal(entry.resources.NanoCpus, expected.cpu * 1000000000);
    assert.equal(entry.resources.Memory, expected.memoryMiB * 1024 * 1024);
    if (target.name === "control") {
      assert.deepEqual(revision.oldSettings, expected.settings);
      assert.deepEqual(revision.newSettings, { ...expected.settings, walSyncMethod: "fdatasync" });
      assert.deepEqual(entry.settings, {
        ...revision.newSettings,
        walInitZero: "on",
        walRecycle: "on",
      });
    } else {
      assert.deepEqual(entry.settings, {
        ...expected.settings,
        walInitZero: "on",
        walRecycle: "on",
      });
    }
    assert.equal(expected.containerName, `pqe-pro-${target.name}-${target.id}`);
    assert.equal(expected.dataVolume, `${expected.containerName}-data`);
    assert.equal(expected.tlsVolume, `${expected.containerName}-tls`);
  }
});

void test("rc8 binds one concrete continuation and rejects retained or foreign targets before I/O", async (t) => {
  const proposalUrl = new URL(
    "../../docs/evidence/pro/2026-10-30T19-13-56.177Z-performance-pg17-control-witness/clean-profile-proposal.json",
    import.meta.url,
  );
  if (
    skipWithoutReferenceEvidence(
      t,
      proposalUrl,
      new URL("rc8-explicit-authorization.json", proposalUrl),
    )
  ) {
    return;
  }
  const bytes = await readFile(proposalUrl);
  const proposal = JSON.parse(bytes);
  const authorization = JSON.parse(
    await readFile(new URL("rc8-explicit-authorization.json", proposalUrl), "utf8"),
  );
  const digest = createHash("sha256").update(bytes).digest("hex");

  assert.equal(digest, "3d1f1aea7f42674df968e5031e933c9439964d1e4a6a6ceba963d43adfe83c1a");
  assert.equal(authorization.proposalSha256, digest);
  assert.equal(authorization.qualificationSet, "candidate-20261031-rc8");
  assert.equal(authorization.providerUuid, proposal.providerUuid);
  assert.equal(proposal.providerUuid, "c9bc26f9-a9e0-4701-a8cf-02eba06b245c");
  assert.equal(proposal.preservation.oldDebtReleaseOrJournalReset, false);
  assert.equal(proposal.preservation.oldContainerStopParkingDeletion, false);
  assert.equal(proposal.preservation.deadlineBudgetOrAcceptanceThresholdIncrease, false);

  const program = `
    const assert = (await import("node:assert/strict")).default;
    const profile = await import(${JSON.stringify(moduleUrl)});
    const retained = [${JSON.stringify(rc3Ids)}, ${JSON.stringify(rc4Ids)}, ${JSON.stringify(rc5Ids)}, ${JSON.stringify(rc6Ids)},
      {pg17:"b057b18b-12c4-4628-b5a5-f52eea8019ac",pg18:"f7874d79-8f65-41a8-ba36-ddc0347fb9a8",control:"24dc324b-e641-4987-94a5-f220604f3967"}];
    const observed = ["pg17", "pg18", "control"].map(name => {
      const target = profile.profileTarget(name);
      const base = {version:1,project:"progressive-query-engine",name,qualificationSet:target.qualificationSet,directory:target.directory,image:target.image,port:target.port,database:target.database,id:target.id,containerId:"a".repeat(64),ownerPassword:"b".repeat(48),readerPassword:"c".repeat(48)};
      for (const previous of retained) {
        assert.throws(() => profile.parseProfileManifest(name, {...base,id:previous[name]}), /PRO_PROFILE_MANIFEST_GUARD/);
      }
      for (const change of [{directory:"/tmp/foreign"},{port:target.port+1},{image:"postgres:foreign"},{qualificationSet:"candidate-20261029-rc7"}]) {
        assert.throws(() => profile.parseProfileManifest(name, {...base,...change}), /PRO_PROFILE_MANIFEST_GUARD/);
      }
      assert.equal(profile.parseProfileManifest(name, base).id, target.id);
      return {target,resources:profile.profileResources(name),settings:profile.profileSettings(name)};
    });
    process.stdout.write(JSON.stringify(observed));
  `;
  const result = await inspectNamespace("candidate-20261031-rc8", {}, program);
  assert.equal(result.stderr, "");
  const observed = JSON.parse(result.stdout);
  assert.equal(observed.length, 3);

  for (const entry of observed) {
    const expected = proposal.profiles.find((value) => value.name === entry.target.name);
    assert.ok(expected);
    assert.equal(entry.target.id, expected.clusterUuid);
    assert.equal(entry.target.port, expected.port);
    assert.equal(entry.target.directory, resolve(expected.directory));
    assert.equal(entry.target.image, expected.image);
    assert.equal(entry.target.dataMountPath, expected.dataMountPath);
    assert.equal(entry.target.dataDirectory, expected.pgdata);
    assert.equal(entry.resources.NanoCpus, expected.cpu * 1000000000);
    assert.equal(entry.resources.Memory, expected.memoryMiB * 1024 * 1024);
    assert.deepEqual(entry.settings, { ...expected.settings, walInitZero: "on", walRecycle: "on" });
  }
});

void test("rc9 binds the explicit manifest and rejects retained identities without ownership I/O", async (t) => {
  const proposalUrl = new URL(
    "../../docs/evidence/pro/2026-11-01T01-53-04.055Z-performance-pg17-comparison/intent-diagnostics/rc9-continuation-proposal.json",
    import.meta.url,
  );
  if (
    skipWithoutReferenceEvidence(t, proposalUrl, new URL("rc9-authorization.json", proposalUrl))
  ) {
    return;
  }
  const bytes = await readFile(proposalUrl);
  const proposal = JSON.parse(bytes);
  const authorization = JSON.parse(
    await readFile(new URL("rc9-authorization.json", proposalUrl), "utf8"),
  );
  const digest = createHash("sha256").update(bytes).digest("hex");

  assert.equal(digest, "14d36c227d7e7ce8cc2731fd68a3845049f37aae2472fa79c4f07520c41271f2");
  assert.equal(authorization.proposalSha256, digest);
  assert.equal(authorization.qualificationSet, "candidate-20261101-rc9");
  assert.equal(authorization.minimumBeforeProvisionGiB, 20);
  assert.equal(proposal.providerUuid, "a0883c04-1401-42f2-994c-cd892b2bad77");
  assert.equal(proposal.preservation.oldDebtReleaseOrJournalReset, false);
  assert.equal(proposal.preservation.oldContainerStopParkingDeletion, false);
  assert.equal(proposal.preservation.deadlineBudgetOrAcceptanceThresholdIncrease, false);

  const program = `
    const assert = (await import("node:assert/strict")).default;
    const profile = await import(${JSON.stringify(moduleUrl)});
    const retained = [${JSON.stringify(rc3Ids)}, ${JSON.stringify(rc4Ids)}, ${JSON.stringify(rc5Ids)}, ${JSON.stringify(rc6Ids)},
      {pg17:"b057b18b-12c4-4628-b5a5-f52eea8019ac",pg18:"f7874d79-8f65-41a8-ba36-ddc0347fb9a8",control:"24dc324b-e641-4987-94a5-f220604f3967"},
      {pg17:"166e05b9-2e0f-4022-ac3f-beabe93b5b19",pg18:"ee28a698-e654-4d23-8905-1f8e8046926c",control:"9f66be2f-dc43-400b-9f05-e8fa4fea0a3a"}];
    const observed = ["pg17", "pg18", "control"].map(name => {
      const target = profile.profileTarget(name);
      const base = {version:1,project:"progressive-query-engine",name,qualificationSet:target.qualificationSet,directory:target.directory,image:target.image,port:target.port,database:target.database,id:target.id,containerId:"a".repeat(64),ownerPassword:"b".repeat(48),readerPassword:"c".repeat(48)};
      for (const previous of retained) {
        assert.throws(() => profile.parseProfileManifest(name, {...base,id:previous[name]}), /PRO_PROFILE_MANIFEST_GUARD/);
      }
      for (const change of [{directory:"/tmp/foreign"},{port:target.port+1},{image:"postgres:foreign"},{qualificationSet:"candidate-20261031-rc8"}]) {
        assert.throws(() => profile.parseProfileManifest(name, {...base,...change}), /PRO_PROFILE_MANIFEST_GUARD/);
      }
      assert.throws(
        () => profile.parseProfileManifest(name, {...base,qualificationSet:"candidate-20261101-rc10"}),
        {name:"ZodError",message: /"qualificationSet"/u},
      );
      assert.equal(profile.parseProfileManifest(name, base).id, target.id);
      return {target,resources:profile.profileResources(name),settings:profile.profileSettings(name)};
    });
    process.stdout.write(JSON.stringify(observed));
  `;
  const result = await inspectNamespace("candidate-20261101-rc9", {}, program);
  assert.equal(result.stderr, "");
  const observed = JSON.parse(result.stdout);
  assert.equal(observed.length, 3);

  for (const entry of observed) {
    const expected = proposal.profiles.find((value) => value.name === entry.target.name);
    assert.ok(expected);
    assert.equal(entry.target.id, expected.clusterUuid);
    assert.equal(entry.target.port, expected.port);
    assert.equal(entry.target.directory, resolve(expected.directory));
    assert.equal(entry.target.image, expected.image);
    assert.equal(entry.target.dataMountPath, expected.dataMountPath);
    assert.equal(entry.target.dataDirectory, expected.pgdata);
    assert.equal(entry.resources.NanoCpus, expected.cpu * 1000000000);
    assert.equal(entry.resources.Memory, expected.memoryMiB * 1024 * 1024);
    assert.deepEqual(entry.settings, {
      ...expected.settings,
      walInitZero: entry.target.name === "control" ? "off" : "on",
      walRecycle: entry.target.name === "control" ? "off" : "on",
    });
  }
});

void test("selected native qualification pins one declared tuple and rejects namespace changes before I/O", async () => {
  const activeUrl = new URL("../pro/active-qualification.ts", import.meta.url).href;
  const guardsUrl = new URL("../pro/control-v6-native-guards.ts", import.meta.url).href;
  const program = `
    const assert = (await import("node:assert/strict")).default;
    const {activeQualification,assertActiveQualification} = await import(${JSON.stringify(activeUrl)});
    const profile = await import(${JSON.stringify(moduleUrl)});
    const {controlV6AncestorGuardSchema} = await import(${JSON.stringify(guardsUrl)});
    assertActiveQualification();
    assert.equal(activeQualification.qualificationSet, profile.qualificationSet);
    assert.equal(Object.isFrozen(activeQualification), true);
    assert.equal(Object.isFrozen(activeQualification.ids), true);
    assert.equal(Object.isFrozen(activeQualification.ports), true);
    for (const name of ["pg17","pg18","control"]) {
      const target = profile.profileTarget(name);
      assert.equal(target.id, activeQualification.ids[name]);
      assert.equal(target.port, activeQualification.ports[name]);
    }
    const owner = {pid:42,runId:"11111111-1111-4111-8111-111111111111",target:"verification-release",qualificationSet:profile.qualificationSet};
    assert.deepEqual(controlV6AncestorGuardSchema.parse(owner), owner);
    const foreignSets = ["candidate-20261029-rc7", "candidate-20261031-rc8", "candidate-20261101-rc9", "candidate-20261104-rc10", "candidate-20261104-rc11", "candidate-20261112-m5-rc12"].filter(value => value !== profile.qualificationSet);
    for (const foreign of foreignSets) {
      assert.throws(() => controlV6AncestorGuardSchema.parse({...owner,qualificationSet:foreign}));
    }
    for (const namespace of [undefined,"component","candidate-20261029-rc6",...foreignSets]) {
      if (namespace === undefined) { delete process.env.PQE_PRO_QUALIFICATION_SET; }
      else { process.env.PQE_PRO_QUALIFICATION_SET = namespace; }
      assert.throws(assertActiveQualification, /EXPLICIT_OWNED_QUALIFICATION_REQUIRED/);
    }
    process.stdout.write("exact selected tuple retained");
  `;

  for (const namespace of [
    "candidate-20261029-rc7",
    "candidate-20261031-rc8",
    "candidate-20261101-rc9",
    "candidate-20261104-rc10",
    "candidate-20261104-rc11",
    "candidate-20261112-m5-rc12",
  ]) {
    const result = await inspectNamespace(namespace, {}, program);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, "exact selected tuple retained");
  }
});

void test("rc10 binds only the approved fresh identities and preserves the finite continuation limits", async (t) => {
  const proposalUrl = new URL(
    "../../docs/evidence/pro/2026-11-04T03-21-50.287Z-postgres-races/clean-profile-continuation-proposal.json",
    import.meta.url,
  );
  if (
    skipWithoutReferenceEvidence(t, proposalUrl, new URL("rc10-authorization.json", proposalUrl))
  ) {
    return;
  }
  const bytes = await readFile(proposalUrl);
  const proposal = JSON.parse(bytes);
  const authorization = JSON.parse(
    await readFile(new URL("rc10-authorization.json", proposalUrl), "utf8"),
  );
  const hash = createHash("sha256").update(bytes).digest("hex");

  assert.equal(hash, "be25db014ca2c0e9cef5459c71150f146f2bd303a08b79d5419cfe372613b09e");
  assert.equal(authorization.proposalSha256, hash);
  assert.equal(authorization.qualificationSet, "candidate-20261104-rc10");
  assert.equal(proposal.providerUuid, "383425d4-5515-4c8c-abe0-a898df7b9b74");
  assert.equal(proposal.disk.minimumBeforeProvisionGiB, 20);
  assert.equal(proposal.unchangedPhysicalEnvelopes.sourceServers.compiledReserved, 63);
  assert.equal(proposal.unchangedPhysicalEnvelopes.controlProviderPostgres.compiledReserved, 28);
  assert.equal(proposal.preservation.oldDebtReleaseOrJournalReset, false);
  assert.equal(proposal.preservation.deadlineBudgetResourceOrThresholdIncrease, false);
  assert.equal(proposal.parking.length, 3);

  const program =
    manifestProgram +
    `
    const assert = (await import("node:assert/strict")).default;
    const retainedIds = {
      pg17: "774b42c6-95cc-428a-a179-9a83f7a437d5",
      pg18: "961b2ae9-f843-46fa-bb8b-a965341797ee",
      control: "142af6a2-6108-4140-b9ae-cc601a10bc5c",
    };

    for (const target of targets) {
      const manifest = {
        version: 1,
        project: "progressive-query-engine",
        name: target.name,
        qualificationSet: target.qualificationSet,
        directory: target.directory,
        image: target.image,
        port: target.port,
        database: target.database,
        id: retainedIds[target.name],
        containerId: "a".repeat(64),
        ownerPassword: "b".repeat(48),
        readerPassword: "c".repeat(48),
      };

      assert.throws(
        () => profile.parseProfileManifest(target.name, manifest),
        /PRO_PROFILE_MANIFEST_GUARD/,
      );
    }
  `;
  const result = await inspectNamespace("candidate-20261104-rc10", {}, program);
  assert.equal(result.stderr, "");
  const identities = JSON.parse(result.stdout);
  assert.equal(identities.length, 3);

  for (const identity of identities) {
    const expected = proposal.profiles.find((profile) => profile.name === identity.name);
    assert.ok(expected);
    assert.equal(identity.expectedId, expected.clusterUuid);
    assert.equal(identity.parsedId, expected.clusterUuid);
    assert.equal(identity.dataMountPath, expected.dataMountPath);
    assert.equal(identity.dataDirectory, expected.pgdata);
    assert.equal(identity.defaultSetAccepted, false);

    for (const flag of [
      "wrongIdRejected",
      "pathRejected",
      "portRejected",
      "setRejected",
      "imageRejected",
    ]) {
      assert.equal(identity[flag], true);
    }
  }
});

void test("rc11 binds the exact approved targets and preserves retained debt and physical limits", async (t) => {
  const proposalUrl = new URL(
    "../../docs/evidence/pro/2026-11-04T10-37-14.632Z-performance-pg17-control-witness/rc11-continuation-proposal.json",
    import.meta.url,
  );
  if (
    skipWithoutReferenceEvidence(t, proposalUrl, new URL("rc11-authorization.json", proposalUrl))
  ) {
    return;
  }
  const bytes = await readFile(proposalUrl);
  const proposal = JSON.parse(bytes);
  const authorization = JSON.parse(
    await readFile(new URL("rc11-authorization.json", proposalUrl), "utf8"),
  );
  const hash = createHash("sha256").update(bytes).digest("hex");

  assert.equal(hash, "2ceda6cdea899cc4ada9c10964987410b25454f2417c2ee1000b2bb35f6cebcd");
  assert.equal(authorization.proposalSha256, hash);
  assert.equal(authorization.qualificationSet, "candidate-20261104-rc11");
  assert.equal(authorization.scope.oneNewGuardedSet, true);
  assert.equal(authorization.scope.databaseContainers, 3);
  assert.equal(authorization.scope.volumes, 6);
  assert.equal(authorization.scope.noFurtherProfileOrParkingOrDebtRelease, true);
  assert.deepEqual(
    authorization.scope.parkOnlyContainerIds,
    proposal.parking.map((entry) => entry.containerId),
  );
  assert.equal(proposal.providerUuid, "a019c354-90ba-4950-984d-e8cde1254a64");
  assert.equal(proposal.disk.minimumBeforeEachProfileCreationGiB, 20);
  assert.equal(proposal.disk.minimumBeforeEachCampaignGiB, 15);
  assert.equal(proposal.unchangedPhysicalEnvelopes.sourceServers.compiledReserved, 63);
  assert.equal(proposal.unchangedPhysicalEnvelopes.controlProviderPostgres.compiledReserved, 28);
  assert.equal(proposal.preservation.rc10PostgresUnits, 39);
  assert.equal(proposal.preservation.rc10ProviderUnits, 18);
  assert.equal(proposal.preservation.oldDebtReleaseOrJournalReset, false);
  assert.equal(proposal.preservation.deadlineBudgetResourceOrThresholdIncrease, false);
  assert.equal(proposal.parking.length, 3);

  const retainedIds = Object.fromEntries(
    proposal.parking.map((entry) => [entry.name, entry.clusterUuid]),
  );
  const program =
    manifestProgram +
    `
    const assert = (await import("node:assert/strict")).default;
    const retainedIds = ${JSON.stringify(retainedIds)};

    for (const target of targets) {
      const manifest = {
        version: 1,
        project: "progressive-query-engine",
        name: target.name,
        qualificationSet: target.qualificationSet,
        directory: target.directory,
        image: target.image,
        port: target.port,
        database: target.database,
        id: retainedIds[target.name],
        containerId: "a".repeat(64),
        ownerPassword: "b".repeat(48),
        readerPassword: "c".repeat(48),
      };

      assert.throws(
        () => profile.parseProfileManifest(target.name, manifest),
        /PRO_PROFILE_MANIFEST_GUARD/,
      );
    }
  `;
  const result = await inspectNamespace("candidate-20261104-rc11", {}, program);

  assert.equal(result.stderr, "");

  const identities = JSON.parse(result.stdout);

  assert.equal(identities.length, 3);

  for (const identity of identities) {
    const expected = proposal.profiles.find((entry) => entry.name === identity.name);

    assert.ok(expected);
    assert.equal(identity.expectedId, expected.clusterUuid);
    assert.equal(identity.parsedId, expected.clusterUuid);
    assert.equal(identity.dataMountPath, expected.dataMountPath);
    assert.equal(identity.dataDirectory, expected.pgdata);
    assert.equal(identity.defaultSetAccepted, false);

    for (const flag of [
      "wrongIdRejected",
      "pathRejected",
      "portRejected",
      "setRejected",
      "imageRejected",
    ]) {
      assert.equal(identity[flag], true);
    }
  }
});

void test("profile I/O and the scoped harness refuse an unset qualification set before any I/O", async () => {
  const environment = { ...process.env };
  delete environment.PQE_PRO_QUALIFICATION_SET;
  const program = `
    const profile = await import(${JSON.stringify(moduleUrl)});
    let code = "none";
    try { await profile.readProfile("pg17"); } catch (error) { code = error.message; }
    let main = "none";
    try { await profile.main("status", "pg17"); } catch (error) { main = error.message; }
    process.stdout.write(JSON.stringify({ set: profile.qualificationSet, code, main }));
  `;
  const imported = await execute(process.execPath, ["--input-type=module", "-e", program], {
    env: environment,
    timeout: 5000,
    maxBuffer: 65536,
  });
  assert.deepEqual(JSON.parse(imported.stdout), {
    set: "component",
    code: "EXPLICIT_OWNED_QUALIFICATION_REQUIRED",
    main: "EXPLICIT_OWNED_QUALIFICATION_REQUIRED",
  });
  const harness = fileURLToPath(new URL("../pro/run.mjs", import.meta.url));
  await assert.rejects(
    execute(process.execPath, [harness, "domains"], {
      env: environment,
      timeout: 10000,
      maxBuffer: 65536,
    }),
    (error) => {
      assert.match(String(error.stderr), /EXPLICIT_OWNED_QUALIFICATION_REQUIRED/u);
      assert.doesNotMatch(String(error.stderr), /DOCKER|resilience\.lock/u);
      return true;
    },
  );
});
