import { errorGuide } from "./errors.mjs";
import ts from "typescript";
import { typeExamples } from "./type-examples.mjs";
import { resolve } from "node:path";
import { overview, operations, meanings } from "./reference.mjs";

// Resolve examples directly against the entry points even before dist exists.
export function checkExamples(entries, options, markdown) {
  const sources = new Map();
  for (const [, name, body] of markdown.matchAll(
    /^```tsx?\n\/\/ ([\w-]+\.tsx?)(?::[^\n]*)?\n([\s\S]*?)^```/gm,
  )) {
    const file = resolve("website", name);
    if (sources.has(file)) {
      throw Error("Duplicate example " + name);
    }
    sources.set(file, body);
  }
  if (!sources.size) {
    throw Error("Missing guide examples");
  }
  const expected = markdown.match(/^```tsx?$/gm)?.length;
  if (sources.size !== expected) {
    throw Error("Every TypeScript example must start with a file name");
  }
  const count = sources.size;
  for (const entry of entries) {
    for (const item of entry.items.filter((item) => item.type)) {
      const sample = typeExamples[item.name];
      if (!sample) {
        throw Error("Missing type example " + item.name);
      }
      const file = resolve("website", entry.name.replaceAll("/", "-") + "-" + item.name + ".ts");
      const code =
        "import type { " + item.name + ' } from "@pqe-pro/' + entry.name + '";\nexport ' + sample;
      sources.set(file, code);
    }
  }
  const settings = {
    ...options,
    rootDir: resolve("."),
    emitDeclarationOnly: false,
    noEmit: true,
    jsx: ts.JsxEmit.ReactJSX,
    paths: Object.fromEntries(entries.map((e) => ["@pqe-pro/" + e.name, [resolve(e.file)]])),
  };
  const host = ts.createCompilerHost(settings);
  const { readFile, fileExists } = host;
  host.readFile = (path) => sources.get(path) ?? readFile(path);
  host.fileExists = (path) => sources.has(path) || fileExists(path);
  const program = ts.createProgram([...sources.keys()], settings, host);
  const errors = [...sources.keys()].flatMap((path) => {
    const file = program.getSourceFile(path);
    return [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)];
  });
  if (errors.length) {
    throw Error(ts.formatDiagnostics(errors, host));
  }
  console.log(count, "guide modules and", sources.size - count, "type examples checked");
}

const special = {
  "PhysicalOperations.run":
    "Track one bounded startup, probe or cancellation task under the authority.",
  "ProviderHandler.execute": "Run the validated calculation and join all work before resolving.",
  "QueryServerOptions.metrics": "Return an authorized private sample for the metrics endpoint.",
  "ExecutionTracing.start": "Start an execution span under the active host context.",
  "ExecutionTrace.end": "Finish the execution span with the logical and cleanup dispositions.",
  "SourceCallTrace.end": "Close the child span with a classified source outcome.",
  "AuthorityClient.verify": "Bind the boot identity to its generation and read the worker grant.",
  "PostgresSource.verify":
    "Check the server marker, role, forced RLS and session identity before serving.",
  "PostgresCoordinationStore.verify":
    "Check control database readiness and installed definitions before election.",
  "ProgressiveReducer.end":
    "Reject EOF with MISSING_COMPLETE unless the terminal event was accepted.",
  "HttpSource.verify":
    "Check remote conformance before routing cooperative requests. A local-only adapter has no cooperative contract to check.",
  "ControlServer.close": "Stop accepting controller traffic and await shutdown of the listener.",
  "PostgresSource.close":
    "Cancel and await outstanding operations and end both pools. Unconfirmed settlement stays charged.",
  "CoordinationService.close":
    "Stop scheduling renewals, join any renewal in progress and relinquish the current epoch.",
  "RuntimeReceiptVerifier.verify":
    "Validate the signed proof and its runtime binding before using it for retirement.",
  "QueryStore.cancel":
    "Abort the current run. The previous completed generation does not become current again.",
  "QueryStore.run":
    "Pass input matching the shared contract. It replaces the current run. The returned ClientRun can only cancel its own generation.",
  "SourceOperation.cancel":
    "Request cancellation of the physical operation. Keep tracking settled even if the result rejects.",
  "ExecutionHandle.cancel":
    "Stop logical consumption for the supplied reason. Acknowledge transport closure separately.",
  "OidcOptions.now": "Read wall time in milliseconds for JWT timestamps. Use Date.now.",
};
const defaults = {
  "defineContract.limits": "referenceLimits",
  "EngineOptions.limits": "referenceEngineLimits",
  "QueryOptions.policy": "the policy of the mode, or referencePolicy",
  "QueryOptions.pageSize": "maxPageSize",
  "QueryOptions.authorizationSources": "[]",
  "QueryOptions.authorizationMaxBusinessCalls": "0 without sources, 1 with them",
  "QueryOptions.enrichment": "disabled",
  "QueryOptions.groupOrder": "[]",
  "PqeOptions.limits": "referenceEngineLimits",
  "PqeOptions.authority": "processAuthority",
  "PqeOptions.telemetry": "none",
  "PqeOptions.shutdown": "{ drainMs: 2000, hardCutoffMs: 5000 }",
  "QueryServerOptions.evidence": "the Authorization header",
  "StoreOptions.previousData": "false",
  "ClientRunOptions.delayMs": "300 for the mode search, otherwise 0",
  "NextQueryBoundaryProps.previousData": "false",
  "FetchTransportOptions.fetch": "globalThis.fetch",
  "ExecutionInput.deliveryMode": "stream",
  "MemoryPlanInput.deliveryMode": "stream",
  "MemoryPlanInput.defer": "[]",
  "QueryDefinition.enrichment": "disabled",
  "QueryDefinition.groupOrder": "[]",
  "PostgresSourceConfig.cleanupReserveMs": "50",
  "PostgresSourceConfig.preparationCapacity": "max(1, capacity − rootReserve)",
  "HttpSourceConfig.preparationCapacity": "max(1, capacity − rootReserve)",
  "SourceAdapter.tenantCapacity": "capacity",
  "PostgresSourceConfig.tenantCapacity": "capacity",
  "MysqlSourceConfig.tenantCapacity": "capacity",
  "MongodbSourceConfig.tenantCapacity": "capacity",
  "HttpSourceConfig.tenantCapacity": "capacity",
  "GrpcSourceConfig.tenantCapacity": "capacity",
  "RedisSourceConfig.tenantCapacity": "capacity",
  "SourceAdapter.failureScope": "engine",
  "PostgresSourceConfig.failureScope": "engine",
  "MysqlSourceConfig.failureScope": "engine",
  "MongodbSourceConfig.failureScope": "engine",
  "MongodbSourceConfig.read": "primary",
  "MongodbSourceConfig.ca": "the public authorities of Node.js",
  "MongodbSourceConfig.authDatabase": "admin",
  "HttpSourceConfig.failureScope": "engine",
  "GrpcSourceConfig.failureScope": "engine",
  "RedisSourceConfig.failureScope": "engine",
};

/** What a class or interface inherits from a declaration that no package exports. */
export function internalBases(checker, declaration) {
  const bases = (declaration.heritageClauses ?? [])
    .filter((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)
    .flatMap((clause) => clause.types)
    .map((type) => checker.getTypeAtLocation(type).symbol?.declarations?.[0])
    .filter(
      (base) =>
        base &&
        (ts.isClassDeclaration(base) || ts.isInterfaceDeclaration(base)) &&
        !base.getSourceFile().isDeclarationFile &&
        !Object.hasOwn(overview, base.name.text),
    );
  return bases.flatMap((base) => [base, ...internalBases(checker, base)]);
}

export function describe(checker, target) {
  const id = target.name;
  if (!Object.hasOwn(overview, id)) {
    throw Error("Write an overview for " + id);
  }
  const declaration = target.declarations[0];
  const format = (type, node) => checker.typeToString(type, node, ts.TypeFormatFlags.NoTruncation);
  const fields = (type, node, owner) =>
    checker
      .getPropertiesOfType(type)
      .filter(
        (property) =>
          !property.declarations?.some(
            (d) =>
              ts.getCombinedModifierFlags(d) &
              (ts.ModifierFlags.Private | ts.ModifierFlags.Protected),
          ),
      )
      .map((property) => {
        const key = property.name;
        const value = checker.getTypeOfSymbolAtLocation(property, node);
        return {
          name: key,
          type: format(value, node),
          optional: Boolean(property.flags & ts.SymbolFlags.Optional),
          initial: defaults[owner + "." + key],
          doc: ts.displayPartsToString(property.getDocumentationComment(checker)),
        };
      });
  const calls = [];
  function signature(method, name, doc) {
    const signature = checker.getSignatureFromDeclaration(method);
    const params = method.parameters
      .filter((p) => p.name.getText() !== "this")
      .map((p) => {
        const t = checker.getTypeAtLocation(p);
        const key = ts.isObjectBindingPattern(p.name) ? "props" : p.name.getText();
        if (!Object.hasOwn(meanings, key)) {
          throw Error("Describe parameter " + key);
        }
        return {
          name: key,
          type: format(t, p),
          optional: Boolean(p.questionToken || p.initializer),
          initial: p.initializer?.getText() ?? defaults[id + "." + key],
          fields:
            p.type &&
            (ts.isTypeLiteralNode(p.type) ||
              ["FramingLimits", "AuthorityClientOptions", "PhysicalBudget"].includes(
                p.type.getText(),
              ))
              ? fields(t, p, id)
              : [],
        };
      });
    calls.push({
      errors: errorGuide(id, name),
      name,
      doc,
      params,
      optional: Boolean(method.questionToken || method.parent?.questionToken),
      result: format(checker.getReturnTypeOfSignature(signature), method),
    });
  }
  let properties = [];
  let variants = [];
  let choices = [];
  if (ts.isFunctionDeclaration(declaration)) {
    signature(declaration, id, overview[id]);
  } else if (ts.isClassDeclaration(declaration) || ts.isInterfaceDeclaration(declaration)) {
    const own = new Set(declaration.members.map((m) => m.name?.getText()));
    const inherited = ts.isClassDeclaration(declaration)
      ? internalBases(checker, declaration)
          .flatMap((base) => [...base.members])
          .filter((m) => !own.has(m.name?.getText()))
      : [];
    for (const m of [...declaration.members, ...inherited]) {
      if (
        m.name?.getText().startsWith("#") ||
        ts.getCombinedModifierFlags(m) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)
      ) {
        continue;
      }
      const name = ts.isConstructorDeclaration(m) ? "constructor" : m.name?.getText();
      const callable =
        ts.isMethodDeclaration(m) || ts.isMethodSignature(m) || ts.isConstructorDeclaration(m)
          ? m
          : m.type && ts.isFunctionTypeNode(m.type)
            ? m.type
            : m.initializer && ts.isArrowFunction(m.initializer)
              ? m.initializer
              : undefined;
      if (callable) {
        const doc = special[id + "." + name] ?? operations[name];
        if (typeof doc !== "string") {
          throw Error("Describe " + id + "." + name);
        }
        signature(callable, name, doc);
      }
    }
    properties = fields(checker.getDeclaredTypeOfSymbol(target), declaration, id).filter(
      (p) =>
        !p.name.startsWith("#") &&
        !calls.some((c) => c.name === p.name) &&
        !["stack", "message", "name", "cause"].includes(p.name),
    );
  } else if (ts.isTypeAliasDeclaration(declaration)) {
    const type = checker.getDeclaredTypeOfSymbol(target);
    if (type.isStringLiteral()) {
      choices = [type.value];
    }
    if (type.isUnion() && type.types.every((t) => t.isStringLiteral())) {
      choices = type.types.map((t) => t.value);
    }
    if (type.isUnion() && type.types.every((t) => t.flags & ts.TypeFlags.Object)) {
      variants = type.types.map((t) => fields(t, declaration, id));
    }
    if (
      !variants.length &&
      !(type.flags & ts.TypeFlags.StringLike) &&
      !checker.isArrayLikeType(type) &&
      !(type.isUnion() && type.types.some((t) => t.flags & ts.TypeFlags.StringLike))
    ) {
      properties = fields(type, declaration, id);
    }
  }
  return { summary: overview[id], calls, properties, variants, choices };
}
