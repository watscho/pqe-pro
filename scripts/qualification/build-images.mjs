import { executeQualificationFile as execute, inspectReferenceDockerHost } from "./docker-host.mjs";
import { randomUUID } from "node:crypto";
import {
  readFile,
  writeFile,
  mkdir,
  readdir,
  lstat,
  copyFile,
  utimes,
  chmod,
  cp,
} from "node:fs/promises";
import { resolve, join, dirname, relative } from "node:path";
import {
  roles,
  referenceNodeImageId,
  verifiedPackage,
  runtimeClosure,
  runtimeManifest,
  runtimeDockerfile,
  sha256,
} from "./image-context.mjs";
import { runtimeEntrypoint } from "./runtime-node-policy.mjs";
import { sharedBuildLock } from "./locks.mjs";
import { artifactFileHashes as fileHashes } from "./file-hashes.mjs";
import { loadBaseAttribution } from "./base-attribution.mjs";
import { dockerBuildDiagnostic } from "./docker-build-diagnostic.mjs";

const buildProfile = Object.freeze({
  network: "none",
  pull: false,
  sourceDateEpoch: 0,
  automaticProvenance: false,
  automaticSbom: false,
  exporter:
    "type=image,push=false,rewrite-timestamp=true,compression=gzip,compression-level=6,force-compression=true,oci-mediatypes=true,unpack=false",
  directoryMode: 0o755,
  fileMode: 0o644,
  rebuild: "fresh-context-no-cache-after-primary-completion-second",
  evidence: "separate-content-hashed-manifest-and-cyclonedx",
});
const argumentsList = process.argv.slice(2);
const executeBuild = argumentsList.includes("--execute");
const values = argumentsList.filter((value) => value !== "--execute");
if (
  values.length !== 4 ||
  values[0] !== "--distribution" ||
  values[2] !== "--base" ||
  !/^node(?::[a-zA-Z0-9_.-]+)?@sha256:[a-f0-9]{64}$/u.test(values[3])
) {
  throw new Error(
    "Use build-images.mjs --distribution <private-package-directory> --base node:<pinned-tag>@sha256:<digest> [--execute]",
  );
}
const distribution = resolve(values[1]);
const base = values[3];
const manifest = JSON.parse(await readFile(join(distribution, "manifest.json"), "utf8"));
if (!/^[a-zA-Z0-9_.-]+\.tgz$/u.test(manifest.filename)) {
  throw new Error("IMAGE_PACKAGE_FILENAME");
}
const packagePath = join(distribution, manifest.filename);
const packageInformation = await lstat(packagePath);
if (!packageInformation.isFile() || packageInformation.size > 64 * 1024 * 1024) {
  throw new Error("IMAGE_PACKAGE_FILE_SIZE_OR_TYPE");
}
const packaged = verifiedPackage(await readFile(packagePath), manifest);
const runId = randomUUID();
const output = resolve("artifacts/images", runId);
await mkdir(output, { recursive: true, mode: 0o700 });
const evidence = {
  version: 1,
  runId,
  packageSha256: manifest.sha256,
  base,
  expectedBaseImageId: referenceNodeImageId,
  executed: executeBuild,
  scope:
    "Private image construction and component checks; final native image/fencing qualification and owner license review are separate",
  rcCertified: false,
  publication: "not performed",
  buildProfile,
  nonInputMetadata: [".DS_Store"],
  images: [],
};

async function command(name, args, options = {}) {
  try {
    const result = await execute(name, args, { maxBuffer: 40 * 1024 * 1024, ...options });
    return result.stdout;
  } catch (error) {
    const codes =
      typeof error.stderr === "string"
        ? [...error.stderr.matchAll(/Error: ([A-Z][A-Z0-9_]{1,95})(?:\r?\n|$)/gu)]
            .map((match) => match[1])
            .slice(0, 8)
        : [];
    evidence.commandFailure = {
      command: name,
      operation: args[0],
      exitCode: Number.isSafeInteger(error.code) ? error.code : null,
      codes,
    };
    const diagnostic = dockerBuildDiagnostic(name, args, error.stderr);
    if (diagnostic) {
      const { contents, ...receipt } = diagnostic;
      try {
        await writeFile(join(output, receipt.path), contents, { flag: "wx", mode: 0o600 });
        evidence.commandFailure.stderrDiagnostic = receipt;
      } catch {
        evidence.commandFailure.stderrDiagnosticFailure = "IMAGE_DOCKER_STDERR_WRITE_FAILED";
      }
    }
    throw new Error(codes[0] ?? "IMAGE_LOCAL_COMMAND_FAILED", { cause: error });
  }
}

async function normalizeContext(directory, prefix = "") {
  const metadata = {};
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((left, right) =>
    left.name.localeCompare(right.name),
  )) {
    if (entry.name === ".DS_Store") {
      continue;
    }
    const path = join(directory, entry.name);
    const information = await lstat(path);
    if (information.isSymbolicLink() || (!information.isDirectory() && !information.isFile())) {
      throw new Error("IMAGE_CONTEXT_NON_REGULAR_FILE");
    }
    const key = prefix + entry.name;
    if (information.isDirectory()) {
      Object.assign(metadata, await normalizeContext(path, key + "/"));
    }
    const mode = information.isDirectory() ? buildProfile.directoryMode : buildProfile.fileMode;
    await chmod(path, mode);
    await utimes(path, 0, 0);
    const normalized = await lstat(path);
    if ((normalized.mode & 0o777) !== mode || normalized.mtimeMs !== 0) {
      throw new Error("IMAGE_CONTEXT_METADATA_UNCONFIRMED");
    }
    metadata[key] = [mode, normalized.mtimeMs];
  }
  await chmod(directory, buildProfile.directoryMode);
  await utimes(directory, 0, 0);
  const root = await lstat(directory);
  if ((root.mode & 0o777) !== buildProfile.directoryMode || root.mtimeMs !== 0) {
    throw new Error("IMAGE_CONTEXT_METADATA_UNCONFIRMED");
  }
  if (!prefix) {
    metadata["."] = [buildProfile.directoryMode, root.mtimeMs];
  }
  return Object.fromEntries(
    Object.entries(metadata).sort(([left], [right]) => left.localeCompare(right)),
  );
}

/** Exercise distinct wall-clock seconds as well as exporter normalization and fresh context identity. */
async function nextBuildSecond(primaryCompletedAt) {
  const boundary = (Math.floor(Date.parse(primaryCompletedAt) / 1000) + 1) * 1000;
  const deadline = performance.now() + 1500;
  if (!Number.isFinite(boundary)) {
    throw new Error("IMAGE_REBUILD_CLOCK_BOUNDARY_UNCONFIRMED");
  }
  while (Date.now() < boundary) {
    if (performance.now() >= deadline) {
      throw new Error("IMAGE_REBUILD_CLOCK_BOUNDARY_UNCONFIRMED");
    }
    await new Promise((accept) => setTimeout(accept, Math.max(1, boundary - Date.now())));
  }
}

const inventoryScript = await readFile("ops/containers/inventory.mjs", "utf8");

let baseInventory;
let baseAttribution;
let builderName;
let releaseLock;
try {
  if (executeBuild) {
    await mkdir(".runtime", { recursive: true });
    releaseLock = await sharedBuildLock(".runtime/resilience.lock");
    if (
      [
        "DOCKER_HOST",
        "DOCKER_CONTEXT",
        "DOCKER_TLS_VERIFY",
        "DOCKER_CERT_PATH",
        "BUILDX_BUILDER",
        "BUILDX_CONFIG",
        "BUILDKIT_HOST",
      ].some((name) => process.env[name])
    ) {
      throw new Error("IMAGE_AMBIENT_DOCKER_OVERRIDE");
    }
    const host = await inspectReferenceDockerHost();
    evidence.dockerDaemonId = host.ID;
    evidence.referenceHost = host;
    builderName = (await command("docker", ["context", "show"])).trim();
    if (!/^[a-zA-Z0-9._-]{1,64}$/u.test(builderName)) {
      throw new Error("IMAGE_LOCAL_BUILD_CONTEXT_REQUIRED");
    }
    const builder = await command("docker", ["buildx", "inspect", builderName]);
    const endpoints = [...builder.matchAll(/^Endpoint:\s+(\S+)\s*$/gmu)].map((match) => match[1]);
    const buildkit = builder.match(/^BuildKit version:\s+([a-zA-Z0-9._+-]{1,64})\s*$/mu)?.[1];
    if (
      Buffer.byteLength(builder) > 65536 ||
      !/^Driver:\s+docker\s*$/mu.test(builder) ||
      !/^Status:\s+running\s*$/mu.test(builder) ||
      endpoints.length !== 1 ||
      endpoints[0] !== builderName ||
      !buildkit
    ) {
      throw new Error("IMAGE_LOCAL_DOCKER_DRIVER_REQUIRED");
    }
    evidence.buildEnvironment = {
      builder: builderName,
      driver: "docker",
      endpoint: builderName,
      buildkit,
    };
    const information = JSON.parse(await command("docker", ["image", "inspect", base]));
    if (
      information.length !== 1 ||
      information[0].Id !== referenceNodeImageId ||
      !information[0].RepoDigests?.includes(base.replace(/:[^/@]+@/u, "@"))
    ) {
      throw new Error("IMAGE_BASE_IDENTITY");
    }
    baseInventory = JSON.parse(
      await command("docker", [
        "run",
        "--rm",
        "--network",
        "none",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--memory",
        "128m",
        "--pids-limit",
        "64",
        "--user",
        "1000:1000",
        "--label",
        "org.pqe.project=progressive-query-engine",
        "--label",
        `org.pqe.image-build=${runId}`,
        "--entrypoint",
        "node",
        base,
        "--input-type=module",
        "-e",
        inventoryScript,
      ]),
    );
    if (
      baseInventory.node !== "v24.16.0" ||
      !["arm64", "x64"].includes(baseInventory.architecture)
    ) {
      throw new Error("IMAGE_NODE_MATRIX");
    }
    await writeFile(
      join(output, "base-os-notices.json"),
      JSON.stringify(baseInventory, null, 2) + "\n",
    );
    const inventoryBytes = await readFile(join(output, "base-os-notices.json"));
    evidence.baseInventorySha256 = sha256(inventoryBytes);
    if ([...baseInventory.packages, ...baseInventory.bundledTools].some((entry) => !entry.notice)) {
      throw new Error("IMAGE_BASE_LICENSE_REVIEW_REQUIRED");
    }
    baseAttribution = await loadBaseAttribution(inventoryBytes);
    evidence.baseAttribution = {
      version: 1,
      manifestSha256: baseAttribution.manifestSha256,
      inventorySha256: baseAttribution.inventorySha256,
      payloadFiles: baseAttribution.payloadFileCount,
      payloadBytes: baseAttribution.payloadBytes,
      totalBytes: baseAttribution.totalBytes,
      representation: "reviewed-aggregate-with-explicit-upstream-omissions",
      legalAssurance: false,
    };
    const noticeManifest = baseAttribution.files.find(
      (file) => file.path === "integration-manifest.json",
    );
    if (!noticeManifest) {
      throw new Error("IMAGE_BASE_ATTRIBUTION_MANIFEST_REQUIRED");
    }
    await writeFile(join(output, "base-attribution.json"), noticeManifest.contents);
  }
  for (const role of Object.keys(roles)) {
    const directory = join(output, role);
    const runtime = join(directory, "runtime");
    await mkdir(runtime, { recursive: true });
    await writeFile(
      join(directory, "Dockerfile"),
      runtimeDockerfile(await readFile("ops/containers/Runtime.Dockerfile", "utf8"), role),
    );
    await copyFile("ops/containers/context.dockerignore", join(directory, ".dockerignore"));
    for (const [path, bytes] of runtimeClosure(packaged.files, role)) {
      await mkdir(dirname(join(runtime, path)), { recursive: true });
      await writeFile(join(runtime, path), bytes);
    }
    for (const path of ["NOTICE.md", "dependency-notices.json", "sbom.cdx.json"]) {
      await writeFile(join(runtime, path), packaged.files.get(path));
    }
    if (baseAttribution) {
      for (const file of baseAttribution.files) {
        const destination = join(runtime, "third-party-notices/base", file.path);
        await mkdir(dirname(destination), { recursive: true });
        await writeFile(destination, file.contents);
      }
    }
    const root = runtimeManifest(packaged.runtime);
    const lock = {
      ...packaged.lock,
      name: root.name,
      packages: { ...packaged.lock.packages, "": { ...root, scripts: undefined } },
    };
    await writeFile(join(runtime, "package.json"), JSON.stringify(root, null, 2) + "\n");
    await writeFile(join(runtime, "npm-shrinkwrap.json"), JSON.stringify(lock, null, 2) + "\n");
    await writeFile(join(runtime, "entrypoint.mjs"), `import "./${roles[role]}";\n`);
    const record = { role, entrypoint: roles[role], preparedHashes: await fileHashes(directory) };
    evidence.images.push(record);
    if (!executeBuild) {
      continue;
    }
    await command(
      "npm",
      [
        "ci",
        "--ignore-scripts",
        "--omit=dev",
        "--include=optional",
        "--audit=false",
        "--fund=false",
      ],
      { cwd: runtime, env: { ...process.env, npm_config_cache: resolve(".runtime/npm-cache") } },
    );
    const installed = JSON.parse(
      await readFile(join(runtime, "node_modules/.package-lock.json"), "utf8"),
    );
    const expectedPaths = Object.keys(packaged.lock.packages).filter(Boolean).sort();
    if (JSON.stringify(Object.keys(installed.packages).sort()) !== JSON.stringify(expectedPaths)) {
      evidence.dependencyMismatch = {
        expected: expectedPaths,
        installed: Object.keys(installed.packages).sort(),
      };
      throw new Error("IMAGE_RUNTIME_DEPENDENCY_SET");
    }
    for (const path of expectedPaths) {
      if (
        installed.packages[path].version !== packaged.lock.packages[path].version ||
        installed.packages[path].integrity !== packaged.lock.packages[path].integrity
      ) {
        throw new Error("IMAGE_RUNTIME_DEPENDENCY_DRIFT");
      }
    }
    record.contextMetadata = await normalizeContext(directory);
    record.contextHashes = await fileHashes(directory);
    record.artifactHash = sha256(
      Buffer.from(
        JSON.stringify({
          role,
          packageSha256: manifest.sha256,
          base,
          buildProfile,
          contextHashes: record.contextHashes,
          contextMetadata: record.contextMetadata,
        }),
      ),
    );
    const iid = join(output, `${role}.iid`);
    const tag = `pqe-private-${role}:${manifest.sha256.slice(0, 16)}`;
    const buildArguments = [
      "build",
      "--builder",
      builderName,
      "--network",
      "none",
      "--pull=false",
      "--provenance=false",
      "--sbom=false",
      "--output",
      buildProfile.exporter,
      "--build-arg",
      `BASE_IMAGE=${base}`,
      "--build-arg",
      "SOURCE_DATE_EPOCH=0",
      "--label",
      `org.pqe.package.sha256=${manifest.sha256}`,
      "--label",
      `org.pqe.artifact.sha256=${record.artifactHash}`,
      "--label",
      `org.pqe.role=${role}`,
    ];
    async function inspectBuiltImage(reference, iidFile) {
      const configId = (await readFile(iidFile, "utf8")).trim();
      const loaded = JSON.parse(await command("docker", ["image", "inspect", reference]));
      if (
        !/^sha256:[a-f0-9]{64}$/u.test(configId) ||
        loaded.length !== 1 ||
        !/^sha256:[a-f0-9]{64}$/u.test(loaded[0].Id) ||
        loaded[0].Descriptor?.digest !== loaded[0].Id ||
        loaded[0].Descriptor?.annotations?.["config.digest"] !== configId ||
        !loaded[0].RepoTags?.includes(reference)
      ) {
        throw new Error("IMAGE_LOADED_MANIFEST_CONFIG_IDENTITY");
      }
      return { configId, image: loaded[0] };
    }
    const primaryStartedAt = new Date().toISOString();
    await command("docker", [...buildArguments, "--iidfile", iid, "--tag", tag, directory]);
    const primaryCompletedAt = new Date().toISOString();
    const firstBuild = await inspectBuiltImage(tag, iid);
    record.imageId = firstBuild.image.Id;
    record.configId = firstBuild.configId;
    record.tag = tag;
    const rebuildIid = join(output, `${role}-rebuild.iid`);
    const rebuildTag = `${tag}-rebuild`;
    const rebuildContext = join(output, `${role}-rebuild-context`);
    await cp(directory, rebuildContext, { recursive: true, errorOnExist: true, force: false });
    const rebuildMetadata = await normalizeContext(rebuildContext);
    const rebuildHashes = await fileHashes(rebuildContext);
    if (
      JSON.stringify(rebuildHashes) !== JSON.stringify(record.contextHashes) ||
      JSON.stringify(rebuildMetadata) !== JSON.stringify(record.contextMetadata)
    ) {
      throw new Error("IMAGE_REBUILD_CONTEXT_DRIFT");
    }
    await nextBuildSecond(primaryCompletedAt);
    const rebuildStartedAt = new Date().toISOString();
    record.reproducibility = {
      primaryContext: relative(output, directory),
      rebuildContext: relative(output, rebuildContext),
      primaryStartedAt,
      primaryCompletedAt,
      rebuildStartedAt,
      distinctContext: directory !== rebuildContext,
      distinctCompletionSecond:
        Math.floor(Date.parse(rebuildStartedAt) / 1000) >
        Math.floor(Date.parse(primaryCompletedAt) / 1000),
      contextHashesEqual: true,
      contextMetadataEqual: true,
      rebuildContextHashes: rebuildHashes,
      rebuildContextMetadata: rebuildMetadata,
      noCache: true,
    };
    await command("docker", [
      ...buildArguments,
      "--no-cache",
      "--iidfile",
      rebuildIid,
      "--tag",
      rebuildTag,
      rebuildContext,
    ]);
    record.reproducibility.rebuildCompletedAt = new Date().toISOString();
    const secondBuild = await inspectBuiltImage(rebuildTag, rebuildIid);
    record.independentRebuildImageId = secondBuild.image.Id;
    record.independentRebuildConfigId = secondBuild.configId;
    if (
      record.independentRebuildImageId !== record.imageId ||
      record.independentRebuildConfigId !== record.configId
    ) {
      throw new Error("IMAGE_REPRODUCIBILITY_UNCONFIRMED");
    }
    const image = JSON.parse(await command("docker", ["image", "inspect", record.imageId]))[0];
    if (
      image.Config.User !== "1000:1000" ||
      JSON.stringify(image.Config.Entrypoint) !== JSON.stringify(runtimeEntrypoint(record.role)) ||
      image.Config.Labels["org.pqe.package.sha256"] !== manifest.sha256 ||
      image.Config.Labels["org.pqe.artifact.sha256"] !== record.artifactHash
    ) {
      throw new Error("IMAGE_RESULT_CONFIGURATION");
    }
    record.architecture = image.Architecture;
    record.rootFsDiffIds = image.RootFS.Layers;
    const runtimeProbe = `
      import {opendir,lstat,readFile} from 'node:fs/promises';
      import {createHash} from 'node:crypto';
      const root='/opt/pqe';
      let files=0;
      let directories=0;
      async function walk(path) {
        if (++directories>8192) throw new Error('IMAGE_RUNTIME_DIRECTORY_LIMIT');
        for await (const entry of await opendir(path)) {
          if (entry.name==='.DS_Store') throw new Error('IMAGE_OS_METADATA_LEAK');
          const selected=path+'/'+entry.name;
          const information=await lstat(selected);
          if (information.isSymbolicLink()) throw new Error('IMAGE_RUNTIME_SYMLINK');
          if (information.isDirectory()) await walk(selected);
          else if (information.isFile()) {
            if (++files>32768) throw new Error('IMAGE_RUNTIME_FILE_LIMIT');
          } else throw new Error('IMAGE_RUNTIME_SPECIAL_FILE');
        }
      }
      for (const name of ['src','tests','.runtime']) {
        try { await lstat(root+'/'+name); throw new Error('IMAGE_PROJECT_SOURCE_LEAK'); }
        catch(error) { if(error.code!=='ENOENT') throw error; }
      }
      await walk(root);
      const notices=${JSON.stringify(baseAttribution.files.map(({ path, sha256: hash, byteLength }) => ({ path, hash, byteLength })))};
      let noticeBytes=0;
      for (const notice of notices) {
        const path=root+'/third-party-notices/base/'+notice.path;
        const information=await lstat(path);
        if (!information.isFile() || information.isSymbolicLink() || information.size!==notice.byteLength || information.size>1048576) throw new Error('IMAGE_BASE_NOTICE_SIZE_OR_TYPE');
        const bytes=await readFile(path);
        if (bytes.length!==notice.byteLength || createHash('sha256').update(bytes).digest('hex')!==notice.hash) throw new Error('IMAGE_BASE_NOTICE_DIGEST');
        noticeBytes+=bytes.length;
        if(noticeBytes>9437184) throw new Error('IMAGE_BASE_NOTICE_TOTAL_BYTES');
      }
      process.stdout.write(JSON.stringify({root,files,directories,metadataFiles:0,projectSourcesAbsent:true,projectTestsAbsent:true,noticeFiles:notices.length,noticeBytes,baseAttributionManifestSha256:'${baseAttribution.manifestSha256}'}));
    `;
    record.runtimeContents = JSON.parse(
      await command("docker", [
        "run",
        "--rm",
        "--network",
        "none",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--memory",
        "128m",
        "--pids-limit",
        "64",
        "--label",
        "org.pqe.project=progressive-query-engine",
        "--label",
        `org.pqe.image-build=${runId}`,
        "--entrypoint",
        "node",
        record.imageId,
        "--input-type=module",
        "-e",
        runtimeProbe,
      ]),
    );
    let startup;
    try {
      await execute("docker", [
        "run",
        "--rm",
        "--network",
        "none",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--memory",
        "128m",
        "--pids-limit",
        "64",
        "--label",
        "org.pqe.project=progressive-query-engine",
        "--label",
        `org.pqe.image-build=${runId}`,
        record.imageId,
        "/run/pqe/absent-config.json",
      ]);
      throw new Error("IMAGE_INVALID_CONFIGURATION_ACCEPTED");
    } catch (error) {
      if (error.code !== 2) {
        throw error;
      }
      startup = error;
    }
    if (
      startup.stdout !== "" ||
      startup.stderr !== `REFERENCE_${role.toUpperCase()}_STARTUP_REQUIRES_TRUSTED_OWNER_RECOVERY\n`
    ) {
      throw new Error("IMAGE_STARTUP_DIAGNOSTIC_DISCLOSURE");
    }
    record.invalidConfigurationExit = 2;
    record.nativeSourceQualification = "pending parent-owned production-image fixtures";
    const bom = JSON.parse(packaged.files.get("sbom.cdx.json").toString("utf8"));
    bom.dependencies ??= [];
    bom.metadata.component = {
      type: "container",
      name: tag,
      version: record.imageId,
      properties: [
        { name: "pqe:base-attribution-manifest-sha256", value: baseAttribution.manifestSha256 },
        {
          name: "pqe:base-attribution-representation",
          value: evidence.baseAttribution.representation,
        },
        { name: "pqe:legal-assurance", value: "not claimed" },
      ],
    };
    bom.externalReferences ??= [];
    bom.externalReferences.push({
      type: "other",
      url: `urn:pqe:base-attribution:sha256:${baseAttribution.manifestSha256}`,
      comment:
        "Exact retained notices/declarations; upstream omissions and unknown versions remain explicit",
    });
    bom.components.push(
      ...baseInventory.packages.map((entry) => ({
        type: "operating-system",
        name: entry.name,
        version: entry.version,
        purl: `pkg:deb/debian/${encodeURIComponent(entry.name)}@${encodeURIComponent(entry.version)}?arch=${entry.architecture}`,
        properties: [{ name: "pqe:copyright-file", value: entry.path }],
      })),
    );
    bom.components.push(
      ...baseInventory.bundledTools.map((entry) => ({
        type: "application",
        name: entry.name,
        version: entry.version,
        properties: [{ name: "pqe:copyright-file", value: entry.path }],
      })),
    );
    const embedded = baseInventory.embeddedPackageInventory;
    if (
      embedded?.version !== 1 ||
      !Array.isArray(embedded.packages) ||
      embedded.packages.length > 2048 ||
      new Set(embedded.packages.map((entry) => entry.path)).size !== embedded.packages.length ||
      embedded.reviewPassed !== false
    ) {
      throw new Error("IMAGE_EMBEDDED_BASE_INVENTORY_REQUIRED");
    }
    const baseReferences = new Map(
      embedded.packages.map((entry) => [
        entry.path,
        `pqe-base-package:${sha256(Buffer.from(entry.path))}`,
      ]),
    );
    for (const entry of embedded.packages) {
      bom.components.push({
        "bom-ref": baseReferences.get(entry.path),
        type: "library",
        name: entry.name,
        version: entry.version,
        purl: `pkg:npm/${entry.name.split("/").map(encodeURIComponent).join("/")}@${encodeURIComponent(entry.version)}`,
        hashes: [{ alg: "SHA-256", content: entry.manifest.sha256 }],
        properties: [
          { name: "pqe:installed-path", value: entry.path },
          { name: "pqe:manifest-path", value: entry.manifest.path },
          { name: "pqe:declared-license", value: JSON.stringify(entry.declaredLicense) },
          { name: "pqe:license-disposition", value: entry.licenseDisposition },
          {
            name: "pqe:notices",
            value: JSON.stringify(
              entry.notices.map(({ path, sha256: hash, bytes }) => ({ path, sha256: hash, bytes })),
            ),
          },
          { name: "pqe:dependency-dispositions", value: JSON.stringify(entry.dependencies) },
          { name: "pqe:base-inventory-sha256", value: evidence.baseInventorySha256 },
          {
            name: "pqe:license-review",
            value: "bounded technical attribution reviewed; no legal assurance",
          },
          { name: "pqe:notice-manifest-sha256", value: baseAttribution.manifestSha256 },
        ],
      });
      bom.dependencies.push({
        ref: baseReferences.get(entry.path),
        dependsOn: [
          ...new Set(
            entry.dependencies.flatMap((dependency) => {
              if (!dependency.installed) {
                return [];
              }
              const reference = baseReferences.get(dependency.installed.path);
              if (!reference) {
                throw new Error("IMAGE_BASE_DEPENDENCY_REFERENCE");
              }
              return [reference];
            }),
          ),
        ],
      });
    }
    for (const bundle of embedded.embeddedBundles) {
      bom.components.push({
        "bom-ref": `pqe-base-bundle:${sha256(Buffer.from(bundle.path))}`,
        type: "file",
        name: bundle.path,
        hashes: [{ alg: "SHA-256", content: bundle.sha256 }],
        properties: [
          { name: "pqe:bundle-disposition", value: bundle.disposition },
          { name: "pqe:base-inventory-sha256", value: evidence.baseInventorySha256 },
        ],
      });
    }
    for (const component of embedded.tools.find((tool) => tool.name === "node").components) {
      bom.components.push({
        "bom-ref": `pqe-node-component:${component.name}`,
        type: "library",
        name: component.name,
        ...(component.version ? { version: component.version } : {}),
        properties: [
          { name: "pqe:version-source", value: "Node process.versions" },
          { name: "pqe:observed-version", value: component.version },
          { name: "pqe:license-disposition", value: component.disposition },
          { name: "pqe:base-inventory-sha256", value: evidence.baseInventorySha256 },
        ],
      });
    }
    await writeFile(join(output, `${role}.sbom.cdx.json`), JSON.stringify(bom, null, 2) + "\n");
  }
  if (
    executeBuild &&
    JSON.parse(await command("docker", ["info", "--format", "{{json .ID}}"])) !==
      evidence.dockerDaemonId
  ) {
    throw new Error("IMAGE_DOCKER_DAEMON_CHANGED");
  }
  evidence.passed = true;
} catch (error) {
  evidence.passed = false;
  evidence.failure = /^[A-Z][A-Z0-9_]{1,95}$/u.test(error.message ?? "")
    ? error.message
    : "IMAGE_PREPARATION_OR_QUALIFICATION_FAILED";
  process.exitCode = 1;
} finally {
  try {
    await releaseLock?.();
  } catch {
    evidence.passed = false;
    evidence.failure = "IMAGE_SHARED_LOCK_CHANGED";
    process.exitCode = 1;
  }
  await writeFile(join(output, "manifest.json"), JSON.stringify(evidence, null, 2) + "\n");
  const hashes = await fileHashes(output);
  await writeFile(
    join(output, "SHA256SUMS"),
    Object.entries(hashes)
      .map(([path, hash]) => `${hash}  ${path}\n`)
      .join(""),
  );
  if (executeBuild && evidence.passed) {
    await writeFile(
      ".runtime/latest-images.json",
      JSON.stringify({
        directory: output,
        manifest: join(output, "manifest.json"),
        packageSha256: manifest.sha256,
      }) + "\n",
      { mode: 0o600 },
    );
  }
  process.stdout.write(
    `[pqe] private images ${evidence.passed ? "prepared" : "failed"}; evidence: ${output}\n`,
  );
}
