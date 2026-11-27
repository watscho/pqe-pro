import { createHash } from "node:crypto";
import { posix } from "node:path";
import ts from "typescript";
import { packageArchive } from "./archive.mjs";
import { runtimeEntrypoint } from "./runtime-node-policy.mjs";

export const roles = Object.freeze({
  worker: "dist/reference/main.js",
  control: "dist/reference-control/main.js",
  provider: "dist/reference-provider/main.js",
});
export const referenceNodeImageId =
  "sha256:2c87ef9bd3c6a3bd4b472b4bec2ce9d16354b0c574f736c476489d09f560a203";

/** Render the fixed role's entrypoint in the reviewed local Dockerfile template. */
export function runtimeDockerfile(template, role) {
  const entrypoint = runtimeEntrypoint(role);
  const marker = 'ENTRYPOINT ["node", "entrypoint.mjs"]';

  if (typeof template !== "string" || template.length > 65536) {
    throw new Error("IMAGE_DOCKERFILE_TEMPLATE");
  }

  const lines = template.split("\n");
  const index = lines.indexOf(marker);
  const entrypoints = lines.filter((line) => /^\s*ENTRYPOINT(?:\s|$)/iu.test(line));
  if (index < 0 || lines.lastIndexOf(marker) !== index || entrypoints.length !== 1) {
    throw new Error("IMAGE_DOCKERFILE_ENTRYPOINT");
  }

  lines[index] =
    `ENTRYPOINT [${entrypoint.map((argument) => JSON.stringify(argument)).join(", ")}]`;

  return lines.join("\n");
}

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function verifiedPackage(compressed, manifest) {
  if (manifest.private !== true || sha256(compressed) !== manifest.sha256) {
    throw new Error("IMAGE_PACKAGE_DIGEST");
  }
  const files = packageArchive(compressed);
  const names = [...files.keys()].sort();
  if (JSON.stringify(names) !== JSON.stringify([...manifest.files].sort())) {
    throw new Error("IMAGE_PACKAGE_FILE_SET");
  }
  for (const [path, bytes] of files) {
    if (
      !/^(dist\/[a-zA-Z0-9/_.-]+\.(?:js|d\.ts)|README\.md|NOTICE\.md|dependency-notices\.json|sbom\.cdx\.json|package\.json|npm-shrinkwrap\.json)$/u.test(
        path,
      ) ||
      /(?:fixture|simulator|lab-identities|(?:^|\/)tests?(?:\/|$))/u.test(path)
    ) {
      throw new Error("IMAGE_PACKAGE_ALLOWLIST");
    }
    if (path.startsWith("dist/") && sha256(bytes) !== manifest.compiledHashes[path]) {
      throw new Error("IMAGE_COMPILED_DIGEST");
    }
  }
  const runtime = JSON.parse(files.get("package.json").toString("utf8"));
  const lock = JSON.parse(files.get("npm-shrinkwrap.json").toString("utf8"));
  if (
    runtime.private !== true ||
    runtime.license ||
    Object.keys(runtime.scripts ?? {}).length ||
    Object.keys(runtime.devDependencies ?? {}).length ||
    lock.lockfileVersion !== 3 ||
    JSON.stringify(runtime.dependencies) !== JSON.stringify(lock.packages[""].dependencies)
  ) {
    throw new Error("IMAGE_RUNTIME_MANIFEST");
  }
  return { files, runtime, lock };
}

/** Compute only the runtime entry point closure; exports and unrelated adapters are not copied. */
export function runtimeClosure(files, role) {
  if (!Object.hasOwn(roles, role)) {
    throw new Error("IMAGE_ROLE");
  }
  const selected = new Map();
  const visit = (path) => {
    if (selected.has(path)) {
      return;
    }
    const content = files.get(path);
    if (!content || !path.startsWith("dist/") || !path.endsWith(".js")) {
      throw new Error("IMAGE_RUNTIME_IMPORT");
    }
    if (/docker-fencer|fencing-journal|lab-identities|fixture|simulator/u.test(path)) {
      throw new Error("IMAGE_OWNER_OR_LAB_CODE");
    }
    selected.set(path, content);
    const source = ts.createSourceFile(path, content.toString("utf8"), ts.ScriptTarget.Latest);
    const specifiers = [];
    const inspect = (node) => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        if (node.moduleSpecifier) {
          if (!ts.isStringLiteral(node.moduleSpecifier)) {
            throw new Error("IMAGE_NON_LITERAL_IMPORT");
          }
          specifiers.push(node.moduleSpecifier.text);
        }
      }
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        if (node.arguments.length !== 1 || !ts.isStringLiteral(node.arguments[0])) {
          throw new Error("IMAGE_NON_LITERAL_IMPORT");
        }
        specifiers.push(node.arguments[0].text);
      }
      ts.forEachChild(node, inspect);
    };
    inspect(source);
    for (const specifier of specifiers) {
      if (specifier.startsWith(".")) {
        visit(posix.normalize(posix.join(posix.dirname(path), specifier)));
      } else if (!specifier.startsWith("node:") && !["pg", "zod", "jose"].includes(specifier)) {
        throw new Error("IMAGE_EXTERNAL_IMPORT");
      }
    }
  };
  visit(roles[role]);
  return selected;
}

export function runtimeManifest(packaged) {
  return {
    name: "pqe-private-reference-runtime",
    version: packaged.version,
    private: true,
    type: "module",
    engines: packaged.engines,
    scripts: {},
    dependencies: packaged.dependencies,
  };
}
