import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const execute = promisify(execFile);
export const m5QualificationSet = "candidate-20261112-m5-rc12";
export const m5DockerTarget = Object.freeze({
  context: "colima-pqe-pro",
  endpoint: "unix:///Users/Vacho_Aivazov/.colima/pqe-pro/docker.sock",
  runtimeId: "c3e844ee-784f-4b7c-805d-d2130ae584a8",
});
const ambientOverrides = Object.freeze([
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
  "DOCKER_TLS",
  "DOCKER_CONFIG",
  "DOCKER_API_VERSION",
  "DOCKER_DEFAULT_PLATFORM",
  "DOCKER_CUSTOM_HEADERS",
  "BUILDX_BUILDER",
  "BUILDX_CONFIG",
  "BUILDKIT_HOST",
]);
const hostSchema = z.object({
  ID: z.string().min(1).max(128),
  Name: z.string().min(1).max(128),
  OperatingSystem: z.string().min(1).max(128),
  Architecture: z.string().min(1).max(32),
  NCPU: z.number().int().positive(),
  MemTotal: z.number().int().positive(),
  ServerVersion: z.string().min(1).max(64),
  DockerRootDir: z.string().min(1).max(256),
  Driver: z.string().min(1).max(64),
});

export function assertDockerEnvironment(environment = process.env) {
  if (ambientOverrides.some((name) => Object.hasOwn(environment, name))) {
    throw new Error("QUALIFICATION_AMBIENT_DOCKER_OVERRIDE");
  }
}

/** Explicit CLI arguments, not a replacement executable or an ambient context mutation. */
export function qualificationDockerArguments(args, environment = process.env) {
  assertDockerEnvironment(environment);
  if (environment.PQE_PRO_QUALIFICATION_SET !== m5QualificationSet) {
    if (
      resolve(fileURLToPath(new URL("../../", import.meta.url))) ===
      "/Users/Vacho_Aivazov/Documents/pqe"
    ) {
      throw new Error("M5_DOCKER_EXPLICIT_TARGET_REQUIRED");
    }
    return [...args];
  }

  let command = [...args];
  if (command[0] === "--host" && command[1] === m5DockerTarget.endpoint) {
    command = command.slice(2);
  }
  if (!command[0] || command[0].startsWith("-")) {
    throw new Error("M5_DOCKER_EXPLICIT_TARGET_CONFLICT");
  }
  if (["context", "buildx", "build"].includes(command[0])) {
    return ["--context", m5DockerTarget.context, ...command];
  }

  return ["--host", m5DockerTarget.endpoint, ...command];
}

/** Preserve each caller's deadlines, buffers and original child ownership. */
export function executeQualificationFile(name, args, options = {}) {
  if (name === "docker" && options.env !== undefined) {
    assertDockerEnvironment(options.env);
  }
  const argumentsList = name === "docker" ? qualificationDockerArguments(args) : args;
  return execute(name, argumentsList, options);
}

/**
 * The CI component mode, selected explicitly and never a fallback: a GitHub-hosted Linux runner
 * carrying only the disposable `component` profiles. The Docker host itself is checked separately by
 * parseReferenceDockerHost.
 */
export function isCiComponentMode(environment = process.env) {
  return (
    environment.PQE_PRO_DOCKER_HOST === "github-actions" &&
    environment.GITHUB_ACTIONS === "true" &&
    environment.PQE_PRO_QUALIFICATION_SET === "component" &&
    process.platform === "linux"
  );
}

/**
 * In CI component mode only, the local configuration ID of the digest-pinned Node image the CI job
 * pulled; the reference host keeps its recorded ID. Set anywhere else, it is refused.
 */
export function ciReferenceNodeImage(environment = process.env) {
  const image = environment.PQE_PRO_CI_NODE_IMAGE;
  if (image === undefined) {
    return undefined;
  }
  if (!isCiComponentMode(environment) || !/^sha256:[a-f0-9]{64}$/u.test(image)) {
    throw new Error("CI_NODE_IMAGE_OUTSIDE_CI_COMPONENT_MODE");
  }
  return image;
}

export function parseReferenceDockerHost(endpoint, raw, environment = process.env) {
  assertDockerEnvironment(environment);
  const host = hostSchema.parse(raw);
  const local = z
    .string()
    .max(512)
    .regex(/^unix:\/\/\/[^\s]+$/u)
    .refine((value) =>
      Array.from(value).every(
        (character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
      ),
    )
    .parse(endpoint);
  if (environment.PQE_PRO_QUALIFICATION_SET === m5QualificationSet) {
    if (
      process.platform !== "darwin" ||
      process.arch !== "arm64" ||
      local !== m5DockerTarget.endpoint ||
      host.ID !== m5DockerTarget.runtimeId ||
      host.Name !== "colima-pqe-pro" ||
      host.OperatingSystem !== "Ubuntu 24.04.4 LTS" ||
      host.Architecture !== "aarch64" ||
      host.NCPU !== 8 ||
      (host.MemTotal !== 8306868224 && Math.abs(host.MemTotal - 8308129792) > 65536) ||
      host.ServerVersion !== "29.2.1" ||
      host.Driver !== "overlayfs" ||
      host.DockerRootDir !== "/var/lib/docker"
    ) {
      throw new Error("M5_DOCKER_REFERENCE_HOST_MISMATCH");
    }
  } else if (environment.PQE_PRO_DOCKER_HOST !== undefined) {
    // CI host mode: selected explicitly, never a fallback. A GitHub-hosted Linux runner's own Docker
    // Engine may carry only the disposable component profiles, never a qualification set.
    if (
      !isCiComponentMode(environment) ||
      local !== "unix:///var/run/docker.sock" ||
      !/^Ubuntu \d/u.test(host.OperatingSystem)
    ) {
      throw new Error("CI_DOCKER_HOST_MISMATCH");
    }
  } else if (!/Docker Desktop/u.test(host.OperatingSystem)) {
    throw new Error("QUALIFICATION_DOCKER_HOST_MATRIX");
  }

  return Object.freeze({ endpoint: local, ...host });
}

export async function inspectReferenceDockerHost() {
  const options = { timeout: 15000, maxBuffer: 1024 * 1024 };
  const endpoint = await executeQualificationFile(
    "docker",
    ["context", "inspect", "--format", "{{json .Endpoints.docker.Host}}"],
    options,
  );
  const information = await executeQualificationFile(
    "docker",
    ["info", "--format", "{{json .}}"],
    options,
  );

  return parseReferenceDockerHost(JSON.parse(endpoint.stdout), JSON.parse(information.stdout));
}

export function qualificationFencerTarget(environment = process.env) {
  assertDockerEnvironment(environment);
  if (environment.PQE_PRO_QUALIFICATION_SET !== m5QualificationSet) {
    return undefined;
  }

  return Object.freeze({ endpoint: m5DockerTarget.endpoint, runtimeId: m5DockerTarget.runtimeId });
}
