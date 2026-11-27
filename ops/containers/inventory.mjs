import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const defaults = Object.freeze({
  maxEntries: 30000,
  maxPackages: 2048,
  maxDepth: 40,
  maxManifestBytes: 256 * 1024,
  maxNoticeBytes: 1024 * 1024,
  maxBundleBytes: 16 * 1024 * 1024,
  maxReadBytes: 32 * 1024 * 1024,
  maxOutputBytes: 32 * 1024 * 1024,
  maxManifestDepth: 24,
  maxManifestKeys: 4096,
  maxManifestNodes: 16384,
  maxManifestArrayItems: 4096,
});
const exactVersion = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const packageName = /^(?:@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+$/u;
const noticeName =
  /^(?:licen[cs]e|unlicense|copying|copyright|notice|third[_-]party[_-](?:licenses?|notices?))(?:$|[._-])/iu;
const licenseDirectory =
  /^(?:licen[cs]es?|notices?|copyrights?|third[_-]party[_-](?:licenses?|notices?))$/iu;

function limitsFrom(overrides) {
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) {
    throw new Error("BASE_INVENTORY_LIMIT_CONFIGURATION");
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (
      !Object.hasOwn(defaults, key) ||
      !Number.isSafeInteger(value) ||
      value <= 0 ||
      value > defaults[key]
    ) {
      throw new Error("BASE_INVENTORY_LIMIT_CONFIGURATION");
    }
  }
  return Object.freeze({ ...defaults, ...overrides });
}

function sameFile(before, after) {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs &&
    before.mode === after.mode &&
    before.nlink === after.nlink
  );
}

function compareStrings(left, right) {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function validPackageName(value) {
  return (
    typeof value === "string" &&
    value.length <= 214 &&
    packageName.test(value) &&
    value.split("/").every((part) => part !== "." && part !== "..")
  );
}

/** JSON.parse validates syntax; this bounded lexical pass also rejects duplicate keys and excessive nesting. */
function manifestValue(text, limits) {
  if (text.charCodeAt(0) === 0xfeff) {
    throw new Error("BASE_MANIFEST_BOM");
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error("BASE_MANIFEST_JSON", { cause: error });
  }
  let index = 0;
  let keyCount = 0;
  let nodes = 0;
  const whitespace = () => {
    while (index < text.length && /\s/u.test(text[index])) {
      index++;
    }
  };
  const string = () => {
    const start = index++;
    while (text[index] !== '"') {
      if (text[index] === "\\") {
        index++;
      }
      index++;
    }
    return JSON.parse(text.slice(start, ++index));
  };
  const visit = (depth) => {
    nodes++;
    if (nodes > limits.maxManifestNodes) {
      throw new Error("BASE_MANIFEST_NODES");
    }
    if (depth > limits.maxManifestDepth) {
      throw new Error("BASE_MANIFEST_DEPTH");
    }
    whitespace();
    if (text[index] === '"') {
      string();
    } else if (text[index] === "{") {
      index++;
      const keys = new Set();
      whitespace();
      while (text[index] !== "}") {
        whitespace();
        const key = string();
        if (keys.has(key)) {
          throw new Error("BASE_MANIFEST_DUPLICATE_KEY");
        }
        keys.add(key);
        keyCount++;
        if (keyCount > limits.maxManifestKeys) {
          throw new Error("BASE_MANIFEST_KEYS");
        }
        whitespace();
        index++;
        visit(depth + 1);
        whitespace();
        if (text[index] !== ",") {
          break;
        }
        index++;
      }
      index++;
    } else if (text[index] === "[") {
      index++;
      let items = 0;
      whitespace();
      while (text[index] !== "]") {
        items++;
        if (items > limits.maxManifestArrayItems) {
          throw new Error("BASE_MANIFEST_ARRAY_ITEMS");
        }
        visit(depth + 1);
        whitespace();
        if (text[index] !== ",") {
          break;
        }
        index++;
      }
      index++;
    } else {
      const start = index;
      while (index < text.length && !/[\s,\]}]/u.test(text[index])) {
        index++;
      }
      const token = text.slice(start, index);
      if (/^[-0-9]/u.test(token) && !Number.isFinite(Number(token))) {
        throw new Error("BASE_MANIFEST_NUMBER");
      }
    }
  };
  visit(0);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("BASE_MANIFEST_OBJECT");
  }
  return parsed;
}

class InventoryReader {
  constructor(root, limits) {
    if (lstatSync(root).isSymbolicLink()) {
      throw new Error("BASE_ROOT_SYMLINK");
    }
    this.root = realpathSync(root);
    this.limits = limits;
    this.entries = 0;
    this.readBytes = 0;
    this.records = new Map();
    this.fileStates = new Map();
    this.directoryStates = new Map();
  }

  path(name) {
    if (!isAbsolute(name)) {
      throw new Error("BASE_PATH_ABSOLUTE_REQUIRED");
    }
    const path = resolve(this.root, `.${name}`);
    if (this.root !== sep && path !== this.root && !path.startsWith(this.root + sep)) {
      throw new Error("BASE_PATH_ESCAPE");
    }
    return path;
  }

  display(path) {
    return "/" + relative(this.root, path).split(sep).join("/");
  }

  inspect(path, optional = false) {
    const suffix = relative(this.root, path);
    if (isAbsolute(suffix) || suffix === ".." || suffix.startsWith(".." + sep)) {
      throw new Error("BASE_PATH_ESCAPE");
    }
    let current = this.root;
    let information = lstatSync(current, { bigint: true });
    for (const part of suffix.split(sep).filter(Boolean)) {
      current = join(current, part);
      try {
        information = lstatSync(current, { bigint: true });
      } catch (error) {
        if (optional && error.code === "ENOENT") {
          return undefined;
        }
        throw error;
      }
      if (information.isSymbolicLink()) {
        throw new Error("BASE_TREE_SYMLINK");
      }
    }
    return information;
  }

  directory(path, depth) {
    if (depth > this.limits.maxDepth) {
      throw new Error("BASE_TREE_DEPTH");
    }
    const before = this.inspect(path);
    if (!before.isDirectory()) {
      throw new Error("BASE_TREE_DIRECTORY");
    }
    const names = [];
    const directory = opendirSync(path, { bufferSize: 32 });
    try {
      for (;;) {
        const entry = directory.readSync();
        if (!entry) {
          break;
        }
        this.entries++;
        if (this.entries > this.limits.maxEntries) {
          throw new Error("BASE_TREE_ENTRY_LIMIT");
        }
        names.push(entry.name);
      }
    } finally {
      directory.closeSync();
    }
    if (!sameFile(before, this.inspect(path))) {
      throw new Error("BASE_TREE_CHANGED");
    }
    this.directoryStates.set(path, before);
    return names.sort();
  }

  read(path, maximum, text = true, optional = false) {
    const existing = this.records.get(path);
    if (existing) {
      if (existing.bytes > maximum) {
        throw new Error("BASE_FILE_TYPE_OR_SIZE");
      }
      if (!text || typeof existing.text === "string") {
        return existing;
      }
    }
    const information = this.inspect(path, optional);
    if (!information) {
      return null;
    }
    if (!information.isFile() || information.nlink !== 1n || information.size > BigInt(maximum)) {
      throw new Error("BASE_FILE_TYPE_OR_SIZE");
    }
    const size = Number(information.size);
    if (this.readBytes + size > this.limits.maxReadBytes) {
      throw new Error("BASE_TOTAL_READ_LIMIT");
    }
    this.readBytes += size;
    const descriptor = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      if (!sameFile(information, fstatSync(descriptor, { bigint: true }))) {
        throw new Error("BASE_FILE_CHANGED");
      }
      const buffer = Buffer.alloc(size + 1);
      let bytes = 0;
      for (;;) {
        const count = readSync(descriptor, buffer, bytes, buffer.length - bytes, bytes);
        bytes += count;
        if (!count || bytes > size) {
          break;
        }
      }
      if (
        bytes !== size ||
        !sameFile(information, fstatSync(descriptor, { bigint: true })) ||
        !sameFile(information, this.inspect(path))
      ) {
        throw new Error("BASE_FILE_CHANGED");
      }
      const data = buffer.subarray(0, bytes);
      const record = {
        path: this.display(path),
        bytes,
        sha256: createHash("sha256").update(data).digest("hex"),
        ...(text
          ? { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data) }
          : {}),
      };
      this.records.set(path, record);
      this.fileStates.set(path, information);
      return record;
    } finally {
      closeSync(descriptor);
    }
  }

  verify() {
    for (const [path, before] of [...this.directoryStates, ...this.fileStates]) {
      if (!sameFile(before, this.inspect(path))) {
        throw new Error("BASE_FILE_CHANGED");
      }
    }
  }
}

function dependencyDeclarations(manifest) {
  const declarations = [];
  for (const kind of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    const values = manifest[kind];
    if (values === undefined) {
      continue;
    }
    if (!values || typeof values !== "object" || Array.isArray(values)) {
      throw new Error("BASE_DEPENDENCY_DECLARATION");
    }
    for (const name of Object.keys(values).sort()) {
      const requested = values[name];
      if (!validPackageName(name) || typeof requested !== "string" || requested.length > 2048) {
        throw new Error("BASE_DEPENDENCY_DECLARATION");
      }
      declarations.push({ kind, name, requested });
    }
  }
  return declarations;
}

function disposition(record, manifest, reader, directory) {
  const declared = manifest.license ?? manifest.licenses ?? null;
  const notices = record.notices;
  if (typeof declared === "string" && declared.startsWith("SEE LICENSE IN ")) {
    const reference = declared.slice("SEE LICENSE IN ".length);
    const target = resolve(directory, reference);
    if (
      !reference ||
      isAbsolute(reference) ||
      target === directory ||
      !target.startsWith(directory + sep)
    ) {
      throw new Error("BASE_LICENSE_REFERENCE_ESCAPE");
    }
    const information = reader.read(target, reader.limits.maxNoticeBytes, true, true);
    if (information && !notices.some((entry) => entry.path === information.path)) {
      notices.push(information);
      notices.sort((left, right) => compareStrings(left.path, right.path));
    }
    return information ? "referenced-notice-review-required" : "missing-referenced-notice";
  }
  if (declared === null) {
    return notices.length
      ? "notice-without-declaration-review-required"
      : "missing-declaration-and-notice";
  }
  if (
    typeof declared !== "string" ||
    !declared.trim() ||
    (manifest.license !== undefined && manifest.licenses !== undefined)
  ) {
    return "ambiguous-declaration-review-required";
  }
  return notices.length
    ? "declared-license-and-notice-review-required"
    : "declared-license-without-notice";
}

/** Inspect installed roots without interpreting a declaration as a legal approval or inventing bundled versions. */
export function inventoryInstalledTools({
  root = "/",
  versions = process.versions,
  limits = {},
} = {}) {
  const reader = new InventoryReader(root, limitsFrom(limits));
  return installedInventory(reader, versions);
}

function installedInventory(reader, versions) {
  const packages = [];
  const index = new Map();
  const ignored = [];
  const bundles = [];
  const tools = [];
  const pendingDependencies = [];
  const globalRoots = [];

  const moduleDirectories = (path, nesting) => {
    const directories = [];
    for (const name of reader.directory(path, nesting)) {
      const candidate = join(path, name);
      if (name === ".bin" || name === ".package-lock.json") {
        ignored.push({
          path: reader.display(candidate),
          disposition: "package-manager-metadata-not-followed",
        });
        continue;
      }
      if (!reader.inspect(candidate).isDirectory()) {
        throw new Error("BASE_NODE_MODULE_ENTRY");
      }
      if (name.startsWith("@")) {
        for (const scopedName of reader.directory(candidate, nesting + 1)) {
          directories.push({ path: join(candidate, scopedName), depth: nesting + 2 });
        }
      } else {
        directories.push({ path: candidate, depth: nesting + 1 });
      }
    }
    return directories;
  };

  const visitPackage = (directory, tool, toolRoot, depth) => {
    if (packages.length >= reader.limits.maxPackages) {
      throw new Error("BASE_PACKAGE_LIMIT");
    }
    const source = reader.read(join(directory, "package.json"), reader.limits.maxManifestBytes);
    const manifest = manifestValue(source.text, reader.limits);
    if (
      !validPackageName(manifest.name) ||
      typeof manifest.version !== "string" ||
      !exactVersion.test(manifest.version) ||
      manifest.version.length > 128
    ) {
      throw new Error("BASE_PACKAGE_IDENTITY");
    }
    const record = {
      tool,
      path: reader.display(directory),
      name: manifest.name,
      version: manifest.version,
      manifest: source,
      declaredLicense: manifest.license ?? null,
      declaredLicenses: manifest.licenses ?? null,
      notices: [],
      dependencies: [],
      reviewPassed: false,
    };
    packages.push(record);
    index.set(directory, record);
    pendingDependencies.push({
      directory,
      record,
      declarations: dependencyDeclarations(manifest),
    });

    const modules = (path, nesting) => {
      for (const candidate of moduleDirectories(path, nesting)) {
        visitPackage(candidate.path, tool, toolRoot, candidate.depth);
      }
    };

    const files = (path, nesting, noticeFolder = false) => {
      for (const name of reader.directory(path, nesting)) {
        const candidate = join(path, name);
        const information = reader.inspect(candidate);
        if (information.isDirectory()) {
          if (name === "node_modules") {
            modules(candidate, nesting + 1);
          } else {
            files(candidate, nesting + 1, noticeFolder || licenseDirectory.test(name));
          }
        } else if (!information.isFile()) {
          throw new Error("BASE_TREE_NON_REGULAR");
        } else if (noticeFolder || noticeName.test(name)) {
          record.notices.push(reader.read(candidate, reader.limits.maxNoticeBytes));
        } else if (
          directory === toolRoot &&
          ((tool === "yarn" && path === join(toolRoot, "lib") && name.endsWith(".js")) ||
            (tool === "node-global" && /\.(?:c|m)?js$/u.test(name)))
        ) {
          bundles.push({
            tool,
            ...reader.read(candidate, reader.limits.maxBundleBytes, false),
            disposition: "embedded-bundle-attribution-review-required",
          });
        }
      }
    };
    files(directory, depth);
    record.licenseDisposition = disposition(record, manifest, reader, directory);
    record.notices.sort((left, right) => compareStrings(left.path, right.path));
    return record;
  };

  const nodeLicense = reader.read(
    reader.path("/usr/local/LICENSE"),
    reader.limits.maxNoticeBytes,
    true,
    true,
  );
  if (
    !versions ||
    typeof versions !== "object" ||
    Array.isArray(versions) ||
    Object.keys(versions).length > 128 ||
    typeof versions.node !== "string" ||
    !exactVersion.test(versions.node)
  ) {
    throw new Error("BASE_NODE_VERSION_TABLE");
  }
  const nodeComponents = Object.entries(versions)
    .sort(([left], [right]) => compareStrings(left, right))
    .map(([name, version]) => {
      if (!/^[A-Za-z0-9_]+$/u.test(name) || typeof version !== "string" || version.length > 256) {
        throw new Error("BASE_NODE_VERSION_TABLE");
      }
      return {
        name,
        version,
        source: "process.versions",
        disposition: version
          ? "node-aggregate-notice-attribution-review-required"
          : "empty-observed-component-version-review-required",
      };
    });
  tools.push({
    name: "node",
    version: versions.node,
    path: "/usr/local/LICENSE",
    notice: nodeLicense?.text ?? null,
    noticeRecord: nodeLicense,
    components: nodeComponents,
    reviewPassed: false,
  });

  const roots = [{ name: "npm", path: reader.path("/usr/local/lib/node_modules/npm") }];
  const globals = reader.path("/usr/local/lib/node_modules");
  if (reader.inspect(globals, true)) {
    for (const candidate of moduleDirectories(globals, 0)) {
      if (candidate.path !== roots[0].path) {
        const record = visitPackage(candidate.path, "node-global", candidate.path, 0);
        globalRoots.push({
          name: record.name,
          version: record.version,
          path: record.path,
          reviewPassed: false,
        });
      }
    }
  }
  const opt = reader.path("/opt");
  const optInformation = reader.inspect(opt, true);
  const yarnRoots = optInformation
    ? reader.directory(opt, 0).filter((name) => /^yarn-v[0-9]/u.test(name))
    : [];
  if (yarnRoots.length > 1) {
    throw new Error("BASE_YARN_ROOT_AMBIGUOUS");
  }
  roots.push({ name: "yarn", path: reader.path(`/opt/${yarnRoots[0] ?? "yarn-unavailable"}`) });
  for (const tool of roots) {
    if (!reader.inspect(tool.path, true)) {
      tools.push({
        name: tool.name,
        version: null,
        path: reader.display(tool.path),
        notice: null,
        disposition: "missing-installed-tool-root",
        reviewPassed: false,
      });
      continue;
    }
    const record = visitPackage(tool.path, tool.name, tool.path, 0);
    if (
      record.name !== tool.name ||
      (tool.name === "yarn" && reader.display(tool.path) !== `/opt/yarn-v${record.version}`)
    ) {
      throw new Error("BASE_TOOL_IDENTITY");
    }
    const license = record.notices.find(
      (entry) => entry.path === reader.display(join(tool.path, "LICENSE")),
    );
    tools.push({
      name: tool.name,
      version: record.version,
      path: reader.display(join(tool.path, "LICENSE")),
      notice: license?.text ?? null,
      noticeRecord: license ?? null,
      manifest: record.manifest.path,
      disposition: record.licenseDisposition,
      reviewPassed: false,
    });
  }

  for (const pending of pendingDependencies) {
    for (const declaration of pending.declarations) {
      let current = pending.directory;
      let found;
      for (;;) {
        found = index.get(join(current, "node_modules", declaration.name));
        if (found || current === reader.root) {
          break;
        }
        current = dirname(current);
      }
      let dependencyDisposition = "declared-dependency-not-individually-installed-review-required";
      if (found) {
        dependencyDisposition = "installed-range-and-license-review-required";
      } else if (declaration.kind === "optionalDependencies") {
        dependencyDisposition = "optional-dependency-not-installed";
      }
      pending.record.dependencies.push({
        ...declaration,
        installed: found ? { path: found.path, name: found.name, version: found.version } : null,
        disposition: dependencyDisposition,
      });
    }
  }
  packages.sort((left, right) => compareStrings(left.path, right.path));
  bundles.sort((left, right) => compareStrings(left.path, right.path));
  ignored.sort((left, right) => compareStrings(left.path, right.path));
  const result = {
    version: 1,
    tools,
    packages,
    embeddedBundles: bundles,
    ignoredEntries: ignored,
    globalRoots,
    limits: reader.limits,
    usage: { entries: reader.entries, readBytes: reader.readBytes },
    reviewPassed: false,
  };
  reader.verify();
  if (Buffer.byteLength(JSON.stringify(result)) > reader.limits.maxOutputBytes) {
    throw new Error("BASE_INVENTORY_OUTPUT_LIMIT");
  }
  return result;
}

/** Pure filesystem constructor for synthetic qualification; the CLI supplies actual dpkg/process values. */
export function inventoryBaseFromRows({
  root = "/",
  versions = process.versions,
  architecture = process.arch,
  rows,
  limits = {},
}) {
  const reader = new InventoryReader(root, limitsFrom(limits));
  if (
    !Array.isArray(rows) ||
    rows.length === 0 ||
    rows.length > 4096 ||
    typeof architecture !== "string" ||
    !/^[a-z0-9_-]{1,64}$/u.test(architecture)
  ) {
    throw new Error("BASE_OS_PACKAGE_LIMIT");
  }
  const identities = new Set();
  const packages = [...rows].sort().map((row) => {
    if (typeof row !== "string" || Buffer.byteLength(row) > 1024) {
      throw new Error("BASE_OS_PACKAGE_ROW");
    }
    const [name, version, packageArchitecture, extra] = row.split("\t");
    if (
      !/^[a-z0-9][a-z0-9+.:_-]{0,255}$/u.test(name) ||
      typeof version !== "string" ||
      !/^[A-Za-z0-9.+:~_-]{1,256}$/u.test(version) ||
      typeof packageArchitecture !== "string" ||
      !/^[a-z0-9-]{1,64}$/u.test(packageArchitecture) ||
      extra !== undefined
    ) {
      throw new Error("BASE_PACKAGE_NAME");
    }
    const identity = `${name}/${packageArchitecture}`;
    if (identities.has(identity)) {
      throw new Error("BASE_OS_PACKAGE_DUPLICATE");
    }
    identities.add(identity);
    const path = `/usr/share/doc/${name.replace(/:[^:]+$/u, "")}/copyright`;
    let source;
    try {
      const canonical = realpathSync(reader.path(path));
      if (!canonical.startsWith(reader.path("/usr/share/doc") + sep)) {
        throw new Error("BASE_OS_NOTICE_ESCAPE");
      }
      source = reader.read(canonical, reader.limits.maxNoticeBytes);
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
      source = null;
    }
    return {
      name,
      version,
      architecture: packageArchitecture,
      path,
      notice: source?.text ?? null,
      noticeRecord: source,
    };
  });
  const embeddedPackageInventory = installedInventory(reader, versions);
  const result = {
    node: `v${versions.node}`,
    architecture,
    packages,
    bundledTools: embeddedPackageInventory.tools,
    embeddedPackageInventory,
    bundledThirdPartyReview:
      "Installed manifests, notices and bundles are inventoried; missing/ambiguous declarations, Node aggregate attribution, Yarn bundled dependencies and legal acceptance require explicit owner review",
  };
  const output = JSON.stringify(result);
  if (Buffer.byteLength(output) > reader.limits.maxOutputBytes) {
    throw new Error("BASE_INVENTORY_OUTPUT_LIMIT");
  }
  return output;
}

export function baseInventory() {
  const rows = execFileSync(
    "dpkg-query",
    ["-W", "-f=${binary:Package}\t${Version}\t${Architecture}\n"],
    { encoding: "utf8", maxBuffer: 1024 * 1024 },
  )
    .trim()
    .split("\n");
  return inventoryBaseFromRows({ rows });
}

const evaluatedAsEntry =
  process.argv[1] === undefined && new URL(import.meta.url).pathname.endsWith("/[eval1]");
if (
  evaluatedAsEntry ||
  (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
) {
  process.stdout.write(baseInventory() + "\n");
}
