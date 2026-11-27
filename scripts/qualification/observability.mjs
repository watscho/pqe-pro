import { executeQualificationFile as execute, inspectReferenceDockerHost } from "./docker-host.mjs";
import { randomUUID, createHash } from "node:crypto";
import { readFile, writeFile, mkdir, lstat } from "node:fs/promises";
import { resolve, join } from "node:path";
import { sharedBuildLock } from "./locks.mjs";

const image = "sha256:fa3302279710be2f21a8301ec17a8b4f2301fd829bd113839b3b6b02b6f191a2";
const reference = "prom/prometheus:v3.15.1";
const assets = [
  "ops/observability/alerts.rules.json",
  "ops/observability/dashboard.json",
  "ops/observability-qualification/contract.json",
  "ops/observability-qualification/component.rules.json",
  "ops/observability-qualification/component-dashboard.json",
  "ops/observability-qualification/dashboard.rules.json",
  "ops/observability-qualification/prometheus.fixture.json",
  "ops/observability-qualification/rules.test.json",
  "ops/observability/component.rules.json",
];
const steps = [
  { id: "version", args: ["--version"] },
  {
    id: "rules",
    args: [
      "check",
      "rules",
      ...[assets[0], assets[8], assets[3], assets[5]].map((path) => `/workspace/${path}`),
    ],
  },
  { id: "config", args: ["check", "config", `/workspace/${assets[6]}`] },
  { id: "evaluation", args: ["test", "rules", `/workspace/${assets[7]}`] },
];
if (process.argv.length === 2) {
  process.stdout.write(
    JSON.stringify({ image, steps, execution: "not performed" }, null, 2) + "\n",
  );
} else if (process.argv.length === 3 && process.argv[2] === "--execute") {
  await qualify();
} else {
  throw new Error("Use observability.mjs [--execute]");
}

async function hashes() {
  const result = {};
  for (const path of assets) {
    const information = await lstat(path);
    if (!information.isFile() || information.isSymbolicLink() || information.size > 262144) {
      throw new Error("OBSERVABILITY_ASSET_BOUNDARY");
    }
    result[path] = createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
  }
  return result;
}

async function command(args) {
  return await execute("docker", args, { timeout: 60000, maxBuffer: 1024 * 1024 });
}

async function removeOwnedContainer(name, runId) {
  let state;
  try {
    state = JSON.parse((await command(["container", "inspect", name])).stdout);
  } catch (error) {
    if (error.code === 1 && /No such (?:object|container)/iu.test(error.stderr ?? "")) {
      return;
    }
    throw new Error("OBSERVABILITY_CONTAINER_ABSENCE_UNCONFIRMED", { cause: error });
  }
  if (
    state.length !== 1 ||
    state[0].Name !== `/${name}` ||
    state[0].Image !== image ||
    state[0].Config.Labels["org.pqe.project"] !== "progressive-query-engine" ||
    state[0].Config.Labels["org.pqe.role"] !== "observability-qualification" ||
    state[0].Config.Labels["org.pqe.run"] !== runId
  ) {
    throw new Error("OBSERVABILITY_CONTAINER_OWNERSHIP_CHANGED");
  }
  await command(["container", "rm", "--force", state[0].Id]);
}

async function qualify() {
  if (
    ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"].some(
      (name) => process.env[name],
    )
  ) {
    throw new Error("OBSERVABILITY_AMBIENT_DOCKER_OVERRIDE");
  }
  await mkdir(".runtime", { recursive: true });
  const release = await sharedBuildLock(".runtime/resilience.lock", "offline-observability");
  const runId = randomUUID();
  const directory = resolve(
    "docs/evidence/pro",
    `${new Date().toISOString().replaceAll(":", "-")}-observability`,
  );
  const outcome = {
    runId,
    scope:
      "Actual pinned offline promtool; synthetic evaluation only, no live scrape, dashboard rendering or external notification",
    startedAt: new Date().toISOString(),
    steps: [],
    passed: false,
  };
  let cleanupConfirmed = true;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    outcome.sourceHashes = await hashes();
    outcome.referenceHost = await inspectReferenceDockerHost();
    const information = JSON.parse((await command(["image", "inspect", reference])).stdout);
    if (information.length !== 1 || information[0].Id !== image || information[0].Os !== "linux") {
      throw new Error("OBSERVABILITY_TOOL_IDENTITY");
    }
    outcome.image = { id: image, os: information[0].Os, architecture: information[0].Architecture };
    const prefix = [
      "run",
      "--rm",
      "--pull=never",
      "--network",
      "none",
      "--read-only",
      "--label",
      "org.pqe.project=progressive-query-engine",
      "--label",
      "org.pqe.role=observability-qualification",
      "--label",
      `org.pqe.run=${runId}`,
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--user",
      "65534:65534",
      "--memory",
      "256m",
      "--cpus",
      "1",
      "--pids-limit",
      "64",
      "--tmpfs",
      "/tmp:rw,nosuid,noexec,size=32m,mode=1777",
      "--tmpfs",
      "/prometheus:rw,nosuid,noexec,size=16m,mode=1777",
      ...["observability", "observability-qualification"].flatMap((name) => [
        "--mount",
        `type=bind,src=${resolve("ops", name)},dst=/workspace/ops/${name},readonly`,
      ]),
      "--workdir",
      "/workspace",
      "--entrypoint",
      "/bin/promtool",
    ];
    for (const proposed of steps) {
      const name = `pqe-observability-${runId}-${proposed.id}`;
      const step = { ...proposed, passed: false };
      outcome.steps.push(step);
      let failure;
      try {
        const result = await command([...prefix, "--name", name, image, ...proposed.args]);
        await writeFile(join(directory, `${step.id}.log`), result.stdout + result.stderr);
        step.passed = true;
      } catch (error) {
        await writeFile(
          join(directory, `${step.id}.log`),
          String(error.stdout ?? "") + String(error.stderr ?? ""),
        );
        step.exitCode = Number.isSafeInteger(error.code) ? error.code : null;
        failure = new Error(`OBSERVABILITY_${step.id.toUpperCase()}_FAILED`, { cause: error });
      } finally {
        try {
          await removeOwnedContainer(name, runId);
        } catch (error) {
          cleanupConfirmed = false;
          failure = error;
        }
      }
      if (failure) {
        throw failure;
      }
    }
    if (JSON.stringify(await hashes()) !== JSON.stringify(outcome.sourceHashes)) {
      throw new Error("OBSERVABILITY_ASSET_DRIFT");
    }
    outcome.passed = true;
  } catch (error) {
    outcome.failure = /^[A-Z][A-Z0-9_]{1,127}$/u.test(error.message ?? "")
      ? error.message
      : "OBSERVABILITY_BOUNDARY_FAILED";
    process.exitCode = 1;
  } finally {
    outcome.completedAt = new Date().toISOString();
    outcome.cleanupConfirmed = cleanupConfirmed;
    await writeFile(join(directory, "outcome.json"), JSON.stringify(outcome, null, 2) + "\n");
    if (cleanupConfirmed) {
      await release();
    }
    if (outcome.passed) {
      await writeFile(".runtime/latest-observability.json", JSON.stringify({ directory }) + "\n");
    }
    process.stdout.write(
      `[pqe] offline observability ${outcome.passed ? "passed" : "failed"}; evidence: ${directory}\n`,
    );
  }
}
