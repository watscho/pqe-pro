import { verifyReferenceBrowser } from "./qualification/reference-browser.ts";
import {
  executeQualificationFile as execute,
  inspectReferenceDockerHost,
} from "./qualification/docker-host.mjs";
import { spawn } from "node:child_process";
import {
  open,
  mkdir,
  readFile,
  unlink,
  statfs,
  writeFile,
  realpath,
  copyFile,
} from "node:fs/promises";
import { resolve, join, relative, dirname } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import {
  sourceManifest,
  verificationPlan,
  releaseSuites,
  validateFinalGates,
} from "./qualification/plan.mjs";
import { suites } from "../tests/pro/suite-registry.mjs";
import { prepareGateCoverage } from "./qualification/gate-coverage.mjs";
import { activeQualification } from "../tests/pro/active-qualification.ts";

const input = process.argv.slice(2);
const executing = input.includes("--execute");
const values = input.filter((value) => value !== "--execute");
if (
  values.length !== 6 ||
  values[0] !== "--profile" ||
  values[2] !== "--node-base" ||
  values[4] !== "--source-sha256" ||
  !/^[a-f0-9]{64}$/u.test(values[5]) ||
  !/^node(?::[a-zA-Z0-9_.-]+)?@sha256:[a-f0-9]{64}$/u.test(values[3])
) {
  throw new Error(
    "Use verify-pro.mjs --profile component|release --node-base node:<tag>@sha256:<digest> --source-sha256 <reviewed-tree-hash> [--execute]",
  );
}
const profile = values[1];
const initial = await sourceManifest();
if (initial.sha256 !== values[5]) {
  throw new Error("QUALIFICATION_REVIEWED_SOURCE_DRIFT");
}
const plan = verificationPlan(profile, values[3], "<generated-private-distribution>");
if (!executing) {
  process.stdout.write(
    JSON.stringify(
      { sourceSha256: initial.sha256, profile, plan, execution: "not performed" },
      null,
      2,
    ) + "\n",
  );
} else {
  await qualify();
}

async function qualify() {
  if (process.env.PQE_PRO_QUALIFICATION_SET !== activeQualification.qualificationSet) {
    throw new Error("QUALIFICATION_EXPLICIT_OWNED_SET_REQUIRED");
  }
  if (
    process.platform !== "darwin" ||
    process.arch !== "arm64" ||
    !/^v24\./u.test(process.version) ||
    Number(process.versions.node.split(".")[1]) < 13 ||
    ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"].some(
      (name) => process.env[name],
    ) ||
    process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0" ||
    ["DATABASE_URL", "PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD"].some(
      (name) => process.env[name],
    )
  ) {
    throw new Error("QUALIFICATION_REFERENCE_HOST_OR_AMBIENT_DATABASE");
  }
  if (profile === "release") {
    for (const name of releaseSuites) {
      if (!Object.hasOwn(suites, name)) {
        throw new Error(`RELEASE_SUITE_NOT_IMPLEMENTED: ${name}`);
      }
    }
  }
  const filesystem = await statfs(".", { bigint: true });
  if (filesystem.bavail * filesystem.bsize < 15n * 1024n * 1024n * 1024n) {
    throw new Error("QUALIFICATION_DISK_HEADROOM");
  }
  await inspectReferenceDockerHost();
  await execute(process.env.PQE_NGINX_BIN ?? "nginx", ["-v"]);
  await execute("openssl", ["version"]);
  for (const image of [
    values[3],
    "postgres@sha256:b8faeff7712663c2773a190181e1246e37e364b887611c04658c28b44e2408fe",
    "postgres@sha256:edb0c08dc33befd0262ab3b5cf1c4f3f8cfd8b09e88c05b45adee29d6761ddb6",
  ]) {
    await execute("docker", ["image", "inspect", image]);
  }
  await mkdir(".runtime", { recursive: true });
  const runId = randomUUID();
  const directory = resolve(
    "docs/evidence/pro",
    `${new Date().toISOString().replaceAll(":", "-")}-verification`,
  );
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const owner =
    JSON.stringify({ pid: process.pid, runId, target: `verification-${profile}` }) + "\n";
  const leasePath = ".runtime/qualification.lock";
  const lease = await open(leasePath, "wx", 0o600);
  await lease.writeFile(owner);
  await lease.sync();
  const outcome = {
    runId,
    profile,
    sourceSha256: initial.sha256,
    startedAt: new Date().toISOString(),
    steps: [],
    passed: false,
  };
  let interrupted = false;
  const stop = () => {
    interrupted = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    outcome.referenceBrowserBefore = await verifyReferenceBrowser(runId, "before");
    await writeFile(
      join(directory, "source-manifest.json"),
      JSON.stringify(initial, null, 2) + "\n",
    );
    const snapshot = join(directory, "source");
    await mkdir(snapshot, { mode: 0o700 });
    for (const [path, expected] of Object.entries(initial.files)) {
      const bytes = await readFile(path);
      if (createHash("sha256").update(bytes).digest("hex") !== expected) {
        throw new Error("QUALIFICATION_SNAPSHOT_INPUT_DRIFT");
      }
      const destination = join(snapshot, path);
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      await copyFile(path, destination);
      if (
        createHash("sha256")
          .update(await readFile(destination))
          .digest("hex") !== expected
      ) {
        throw new Error("QUALIFICATION_SNAPSHOT_COPY_DRIFT");
      }
    }
    const sourceArchive = join(directory, "source.tar.gz");
    await execute("tar", ["-czf", sourceArchive, "-C", snapshot, "."], {
      timeout: 30000,
      maxBuffer: 1024 * 1024,
    });
    outcome.sourceArtifact = {
      snapshotPath: relative(process.cwd(), snapshot),
      archivePath: relative(process.cwd(), sourceArchive),
      archiveSha256: createHash("sha256")
        .update(await readFile(sourceArchive))
        .digest("hex"),
      sourceSha256: initial.sha256,
      files: Object.keys(initial.files).length,
    };
    let distribution;
    for (const proposed of plan) {
      if (interrupted) {
        throw new Error("QUALIFICATION_INTERRUPTED_AFTER_CLEANUP");
      }
      if ((await sourceManifest()).sha256 !== initial.sha256) {
        throw new Error("QUALIFICATION_SOURCE_DRIFT");
      }
      const step = {
        ...proposed,
        args: proposed.args.map((value) => {
          if (value === "<generated-private-distribution>") {
            return distribution;
          }
          if (value === "<verification-evidence-directory>") {
            return relative(process.cwd(), directory);
          }
          return value;
        }),
      };
      if (step.args.some((value) => typeof value !== "string")) {
        throw new Error("QUALIFICATION_PACKAGE_NOT_CREATED");
      }
      if (step.id === "final-receipts") {
        outcome.referenceBrowserAfter = await verifyReferenceBrowser(runId, "after");
        outcome.obligationIndex = await prepareGateCoverage(
          relative(process.cwd(), directory),
          outcome,
          initial,
        );
        await writeFile(join(directory, "outcome.json"), JSON.stringify(outcome, null, 2) + "\n");
      }
      let shared;
      if (step.sharedLock) {
        shared = await open(".runtime/resilience.lock", "wx", 0o600);
        await shared.writeFile(owner);
        await shared.sync();
      }
      const log = await open(join(directory, `${step.id}.log`), "wx", 0o600);
      const startedAt = new Date().toISOString();
      let code;
      let lockChanged = false;
      try {
        const childEnvironment = {
          ...process.env,
          PLAYWRIGHT_BROWSERS_PATH: resolve(".cache/playwright"),
        };
        delete childEnvironment.PQE_REFERENCE_BROWSER_GUARD;
        if (shared) {
          childEnvironment.PQE_REFERENCE_BROWSER_GUARD = owner;
        }
        delete childEnvironment.PQE_PRO_IMAGE_MANIFEST;
        if (step.id.startsWith("release-")) {
          const images = JSON.parse(await readFile(".runtime/latest-images.json", "utf8"));
          if (
            images.packageSha256 !== outcome.packageSha256 ||
            typeof images.manifest !== "string"
          ) {
            throw new Error("QUALIFICATION_CURRENT_IMAGES_REQUIRED");
          }
          childEnvironment.PQE_PRO_IMAGE_MANIFEST = images.manifest;
        }
        code = await new Promise((accept, reject) => {
          const child = spawn(step.command, step.args, {
            stdio: ["ignore", log.fd, log.fd],
            env: childEnvironment,
          });
          child.once("error", reject);
          child.once("exit", (exit, signal) => accept(exit ?? (signal ? 128 : 1)));
        });
        await log.sync();
      } finally {
        await log.close();
        if (shared) {
          await shared.close();
          if ((await readFile(".runtime/resilience.lock", "utf8")) !== owner) {
            lockChanged = true;
          } else if (["legacy-proxy-browser", "packed-consumers"].includes(step.id) && code !== 0) {
            outcome.browserGuardRetained = {
              stepId: step.id,
              reason: "BROWSER_CHILD_FAILED_OR_CLEANUP_UNCONFIRMED",
            };
          } else {
            await unlink(".runtime/resilience.lock");
          }
        }
      }
      if (lockChanged) {
        throw new Error("QUALIFICATION_SHARED_LOCK_CHANGED");
      }
      outcome.steps.push({
        ...step,
        startedAt,
        completedAt: new Date().toISOString(),
        exitCode: code,
      });
      await writeFile(join(directory, "outcome.json"), JSON.stringify(outcome, null, 2) + "\n");
      if (code !== 0) {
        throw new Error("QUALIFICATION_STEP_FAILED");
      }
      if (step.id === "private-package") {
        const packaged = JSON.parse(await readFile(".runtime/latest-package.json", "utf8"));
        distribution = packaged.directory;
        outcome.packageSha256 = packaged.sha256;
        const packageManifest = await readFile(join(distribution, "manifest.json"));
        const packageBytes = await readFile(packaged.path);
        if (
          createHash("sha256").update(packageBytes).digest("hex") !== packaged.sha256 ||
          (await realpath(distribution)) !== resolve(distribution) ||
          !resolve(distribution).startsWith(resolve("artifacts/distribution") + "/")
        ) {
          throw new Error("QUALIFICATION_PACKAGE_ARTIFACT_IDENTITY");
        }
        await writeFile(join(directory, "package-manifest.json"), packageManifest, { flag: "wx" });
        await writeFile(join(directory, "package.tgz"), packageBytes, { flag: "wx" });
        outcome.packageArtifact = {
          path: relative(process.cwd(), packaged.path),
          manifestPath: relative(process.cwd(), join(distribution, "manifest.json")),
          manifestSha256: createHash("sha256").update(packageManifest).digest("hex"),
          sha256: packaged.sha256,
          evidencePath: relative(process.cwd(), join(directory, "package.tgz")),
        };
      }
      if (step.id === "reference-images") {
        const selected = JSON.parse(await readFile(".runtime/latest-images.json", "utf8"));
        const imagePath = resolve(selected.manifest);
        if (
          !imagePath.startsWith(resolve("artifacts/images") + "/") ||
          (await realpath(imagePath)) !== imagePath
        ) {
          throw new Error("QUALIFICATION_IMAGE_ARTIFACT_PATH");
        }
        const imageManifest = await readFile(imagePath);
        const images = JSON.parse(imageManifest.toString("utf8"));
        if (
          images.passed !== true ||
          images.executed !== true ||
          images.packageSha256 !== outcome.packageSha256 ||
          !Array.isArray(images.images) ||
          images.images.length !== 3 ||
          new Set(images.images.map((image) => image.role)).size !== 3 ||
          !images.images.every(
            (image) =>
              /^sha256:[a-f0-9]{64}$/u.test(image.imageId) &&
              image.imageId === image.independentRebuildImageId &&
              image.configId === image.independentRebuildConfigId,
          )
        ) {
          throw new Error("QUALIFICATION_IMAGE_ARTIFACT_IDENTITY");
        }
        const checksumPath = join(dirname(imagePath), "SHA256SUMS");
        const checksums = await readFile(checksumPath);
        await writeFile(join(directory, "image-manifest.json"), imageManifest, { flag: "wx" });
        await writeFile(join(directory, "image-SHA256SUMS"), checksums, { flag: "wx" });
        outcome.imageArtifact = {
          manifestPath: relative(process.cwd(), imagePath),
          manifestSha256: createHash("sha256").update(imageManifest).digest("hex"),
          checksumPath: relative(process.cwd(), checksumPath),
          checksumSha256: createHash("sha256").update(checksums).digest("hex"),
          packageSha256: images.packageSha256,
          baseAttributionManifestSha256: images.baseAttribution.manifestSha256,
          images: images.images.map(({ role, imageId, configId, artifactHash }) => ({
            role,
            imageId,
            configId,
            artifactHash,
          })),
        };
      }
      await writeFile(join(directory, "outcome.json"), JSON.stringify(outcome, null, 2) + "\n");
    }
    if ((await sourceManifest()).sha256 !== initial.sha256) {
      throw new Error("QUALIFICATION_SOURCE_DRIFT");
    }
    if (profile === "release") {
      const gatesBytes = await readFile("docs/release/final-gates.json");
      if (gatesBytes.length > 1024 * 1024) {
        throw new Error("RELEASE_GATE_RECEIPT_SIZE");
      }
      const gates = JSON.parse(gatesBytes.toString("utf8"));
      await writeFile(join(directory, "final-gates.json"), gatesBytes);
      outcome.finalGatesSha256 = createHash("sha256").update(gatesBytes).digest("hex");
      validateFinalGates(gates, initial.sha256, outcome.packageSha256);
      for (const gate of gates.gates) {
        for (const entry of gate.evidence) {
          if ((await realpath(entry.path)) !== resolve(entry.path)) {
            throw new Error("RELEASE_EVIDENCE_SYMLINK");
          }
          const hash = createHash("sha256")
            .update(await readFile(entry.path))
            .digest("hex");
          if (hash !== entry.sha256) {
            throw new Error("RELEASE_EVIDENCE_DRIFT");
          }
        }
      }
    }
    if (profile === "component") {
      outcome.referenceBrowserAfter = await verifyReferenceBrowser(runId, "after");
    }
    outcome.passed = !interrupted;
  } catch {
    outcome.failure = "QUALIFICATION_FAILED_OR_INCOMPLETE";
    process.exitCode = 1;
  } finally {
    outcome.completedAt = new Date().toISOString();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await lease.close();
    if ((await readFile(leasePath, "utf8")) === owner) {
      await unlink(leasePath);
    } else {
      outcome.passed = false;
      outcome.failure = "QUALIFICATION_PIPELINE_LOCK_CHANGED";
      process.exitCode = 1;
    }
    await writeFile(join(directory, "outcome.json"), JSON.stringify(outcome, null, 2) + "\n");
    process.stdout.write(
      `[pqe] ${profile} verification ${outcome.passed ? "passed" : "failed"}; evidence: ${directory}; publication not performed\n`,
    );
  }
}
