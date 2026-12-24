import * as z from "zod";
import {
  exactIds,
  freezePlain,
  identifier,
  parseCell,
  plainBytes,
  rawBatchSchema,
  rawPageSchema,
  snapshot,
  streamedTogether,
  type Entity,
  type Schema,
} from "../domain/query-model.ts";
import { policyForMode } from "../domain/query-modes.ts";
import type {
  LoaderResult,
  GroupName,
  QueryOptions,
  RuntimeQuery,
  Schemas,
  TaskContext,
  VerifiedIdentity,
  GroupArguments,
} from "./generic-contracts.ts";
import { QueryRejection } from "./query-rejection.ts";
import {
  preparationStructure,
  publicValueStructure,
  type JsonStructureLimits,
} from "../domain/json-structure.ts";

export { defineContract } from "../../protocol/contract.ts";
import { defineContract } from "../../protocol/contract.ts";
function typedGroups<S extends Schemas>(
  schemas: S,
  names: readonly string[],
): readonly GroupName<S>[] {
  const result: GroupName<S>[] = [];
  const valid = (name: string): name is GroupName<S> => Object.hasOwn(schemas, name);
  for (const name of names) {
    if (!valid(name)) {
      throw new Error("UNKNOWN_GROUP");
    }
    result.push(name);
  }
  if (new Set(result).size !== result.length) {
    throw new Error("DUPLICATE_GROUP");
  }
  return Object.freeze(result);
}
function contextFor<A, H>(
  context: TaskContext<unknown>,
  identitySchema: Schema<H>,
  authSchema: Schema<A>,
  maximum: number,
): TaskContext<A, H> {
  const identity = Object.freeze({
    ...context.identity,
    context: snapshot(identitySchema, context.identity.context, 4096, preparationStructure),
  });
  return Object.freeze({
    ...context,
    identity,
    authorized: snapshot(authSchema, context.authorized, maximum, preparationStructure),
  });
}
const nullSchema = z.null();
export function defineQuery<I, B extends Entity, S extends Schemas, A, H>(
  definition: QueryOptions<I, B, S, A, H>,
): RuntimeQuery {
  const contract = defineContract(definition.contract);
  const identityContext = definition.identityContext;
  const authorizationOutput = definition.authorizationOutput;
  const policy = Object.freeze(policyForMode(contract.mode, definition.policy));
  const enrichment = definition.enrichment === true;
  const { root } = definition;
  if (!root && !enrichment) {
    throw new Error("MISSING_ROOT_DEFINITION");
  }
  z.literal(1).optional().parse(root?.maxBusinessCalls);
  const rootTimeoutMs = root?.timeoutMs ?? policy.requiredDeadlineMs;
  const authorizationSources = Object.freeze([...(definition.authorizationSources ?? [])]);
  const authorizationMaxBusinessCalls =
    definition.authorizationMaxBusinessCalls ?? (authorizationSources.length ? 1 : 0);
  if (
    !Number.isSafeInteger(rootTimeoutMs) ||
    rootTimeoutMs <= 0 ||
    rootTimeoutMs > policy.requiredDeadlineMs ||
    ![0, 1].includes(authorizationMaxBusinessCalls)
  ) {
    throw new Error("INVALID_CALL_OR_DEADLINE_POLICY");
  }
  if (
    new Set(authorizationSources).size !== authorizationSources.length ||
    (authorizationMaxBusinessCalls === 0 && authorizationSources.length !== 0)
  ) {
    throw new Error("INVALID_AUTHORIZATION_SOURCES");
  }
  const groupMetadata: Record<
    string,
    { readonly source: string; readonly timeoutMs: number; readonly maxBatchSize: number }
  > = {};
  for (const name in definition.groups) {
    const group = definition.groups[name];
    z.literal(1).optional().parse(group.maxBusinessCalls);
    const timeoutMs = group.timeoutMs ?? policy.maxDurationMs - policy.requiredDeadlineMs;
    const maxBatchSize = group.maxBatchSize ?? contract.limits.maxPageSize;
    if (
      !Object.hasOwn(contract.groups, name) ||
      !Number.isSafeInteger(maxBatchSize) ||
      maxBatchSize < contract.limits.maxPageSize ||
      !Number.isFinite(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs > policy.maxDurationMs
    ) {
      throw new Error("INVALID_GROUP_DEFINITION");
    }
    groupMetadata[name] = Object.freeze({
      source: identifier.parse(group.source),
      timeoutMs,
      maxBatchSize,
    });
  }
  const groupCount = Object.keys(groupMetadata).length;
  if (groupCount !== Object.keys(contract.groups).length) {
    throw new Error("MISSING_GROUP_DEFINITION");
  }
  // A mode promises its parallel groups; the raw limits may still state a policy they cannot reach.
  if (
    root &&
    contract.mode !== undefined &&
    streamedTogether(contract.limits, policy, groupCount) <
      Math.min(groupCount, policy.maxConcurrentGroups)
  ) {
    throw new Error("GROUPS_CANNOT_RUN_TOGETHER");
  }
  const listed: readonly string[] = [...(definition.groupOrder ?? [])];
  if (
    new Set(listed).size !== listed.length ||
    listed.some((name) => !Object.hasOwn(groupMetadata, name))
  ) {
    throw new Error("INVALID_GROUP_ORDER");
  }
  authorizationSources.forEach((source) => identifier.parse(source));
  const rootMetadata = root
    ? Object.freeze({ source: identifier.parse(root.source), timeoutMs: rootTimeoutMs })
    : undefined;
  const rootLoad = root?.load.bind(root);
  const authorize = definition.authorize.bind(definition);
  const pageSizeOf = definition.pageSize?.bind(definition) ?? (() => contract.limits.maxPageSize);
  const groupLoads = new Map<
    string,
    (
      args: GroupArguments<unknown, Entity>,
      context: TaskContext<unknown>,
    ) => Promise<readonly { readonly id: string; readonly result: LoaderResult<unknown> }[]>
  >();
  for (const name in definition.groups) {
    const group = definition.groups[name];
    const load = group.load.bind(group);
    const schema = contract.groups[name];
    if (!schema) {
      throw new Error("MISSING_GROUP_SCHEMA");
    }
    groupLoads.set(name, async (args, context) => {
      const input = snapshot(contract.input, args.input, 16384);
      const typedArgs =
        args.mode === "query"
          ? {
              mode: "query" as const,
              input,
              ids: args.ids,
              items: args.items.map((item) =>
                snapshot(
                  contract.base,
                  item,
                  contract.limits.maxBaseItemBytes,
                  publicValueStructure,
                ),
              ),
            }
          : { mode: "enrichment" as const, input, ids: args.ids };
      if (args.mode === "enrichment" && !enrichment) {
        throw new Error("ENRICHMENT_UNSUPPORTED");
      }
      const result = rawBatchSchema.parse(
        await load(
          typedArgs,
          contextFor(
            context,
            identityContext,
            authorizationOutput,
            contract.limits.maxAuthorizedContextBytes,
          ),
        ),
      );
      exactIds(result, args.ids);
      // §16: patch rows follow root order whatever order the loader returned.
      const rows = new Map(result.map((row) => [row.id, row]));
      return Object.freeze(
        args.ids.map((id) => {
          const row = rows.get(id);
          if (!row) {
            throw new Error("INVALID_BATCH_IDS");
          }

          return Object.freeze({
            id,
            result: parseCell(schema, row.result, contract.limits.maxGroupValueBytes),
          });
        }),
      );
    });
  }
  return Object.freeze({
    enrichment,
    id: contract.id,
    contract,
    policy,
    authorizationSources,
    authorizationMaxBusinessCalls,
    ...(rootMetadata ? { root: rootMetadata } : {}),
    groups: Object.freeze(groupMetadata),
    startOrder(requested: readonly string[]) {
      const timeout = (name: string) => groupMetadata[name]?.timeoutMs ?? 0;
      return [
        ...listed.filter((name) => requested.includes(name)),
        ...requested
          .filter((name) => !listed.includes(name))
          .sort((left, right) => timeout(left) - timeout(right)),
      ];
    },
    async prepare(
      raw: unknown,
      names: readonly string[],
      identity: VerifiedIdentity,
      context: TaskContext<null>,
      requestedIds?: readonly string[],
    ) {
      const input = requestInput(contract.input, raw);
      const groups = typedGroups(contract.groups, names);
      const typedIdentity = Object.freeze({
        ...identity,
        context: protectedValue(
          identityContext,
          identity.context,
          4096,
          "INVALID_IDENTITY_RESULT",
          preparationStructure,
        ),
      });
      let ids: readonly string[] | undefined;
      try {
        ids = requestedIds === undefined ? undefined : exactIds(requestedIds.map((id) => ({ id })));
      } catch {
        throw new QueryRejection("INVALID_REQUEST");
      }
      if (ids && (!enrichment || !ids.length || ids.length > pageSizeOf(input))) {
        throw new QueryRejection("INVALID_REQUEST");
      }
      const authorization = await authorize(
        { input, groups, ...(ids ? { ids } : {}) },
        contextFor({ ...context, identity: typedIdentity }, identityContext, nullSchema, 4096),
      );
      const authorized = protectedValue(
        authorizationOutput,
        authorization,
        contract.limits.maxAuthorizedContextBytes,
        "INVALID_AUTHORIZATION_RESULT",
        preparationStructure,
      );
      const pageSize = pageSizeOf(input);
      if (
        !Number.isSafeInteger(pageSize) ||
        pageSize < 1 ||
        pageSize > contract.limits.maxPageSize
      ) {
        throw new Error("INVALID_PAGE_SIZE");
      }
      return Object.freeze({ input, authorized, pageSize, identity: typedIdentity });
    },
    async loadRoot(raw: unknown, context: TaskContext<unknown>) {
      if (!rootLoad) {
        throw new QueryRejection("QUERY_NOT_FOUND");
      }
      const input = snapshot(contract.input, raw, 16384);
      const loaded = await rootLoad(
        input,
        contextFor(
          context,
          identityContext,
          authorizationOutput,
          contract.limits.maxAuthorizedContextBytes,
        ),
      );
      const page = protectedValue(
        rawPageSchema,
        loaded,
        contract.limits.maxMaterializedBytes,
        "INVALID_ROOT_RESULT",
      );
      const items = page.items.map((item) =>
        protectedValue(
          contract.base,
          item,
          contract.limits.maxBaseItemBytes,
          "INVALID_ROOT_RESULT",
          publicValueStructure,
        ),
      );
      try {
        exactIds(items);
      } catch (cause) {
        throw new QueryRejection("INVALID_ROOT_RESULT", { cause });
      }
      if (items.length > pageSizeOf(input)) {
        throw new QueryRejection("INVALID_ROOT_RESULT", { cause: new Error("PAGE_SIZE_EXCEEDED") });
      }
      if (
        (items.length === 0 && page.pageInfo.hasNextPage) ||
        (page.pageInfo.endCursor !== null &&
          new TextEncoder().encode(page.pageInfo.endCursor).byteLength > 2048) ||
        plainBytes({ items, pageInfo: page.pageInfo }) > contract.limits.maxMaterializedBytes
      ) {
        throw new QueryRejection("INVALID_ROOT_RESULT", {
          cause: new Error("INVALID_PAGE_INFO_OR_BYTE_LIMIT"),
        });
      }
      const result = { items: Object.freeze(items), pageInfo: Object.freeze({ ...page.pageInfo }) };
      freezePlain(result);
      return result;
    },
    loadGroup(name: string, args: GroupArguments<unknown, Entity>, context: TaskContext<unknown>) {
      const load = groupLoads.get(name);
      if (!load) {
        return Promise.reject(new Error("UNKNOWN_GROUP"));
      }
      return load(args, context);
    },
  });
}
export class QueryRegistry {
  #queries = new Map<string, RuntimeQuery>();
  constructor(queries: readonly RuntimeQuery[]) {
    for (const query of queries) {
      if (this.#queries.has(query.id)) {
        throw new Error("DUPLICATE_QUERY_ID");
      }
      this.#queries.set(query.id, query);
    }
    if (!queries.length || queries.length > 64) {
      throw new Error("INVALID_QUERY_REGISTRY_SIZE");
    }
  }
  get(id: string): RuntimeQuery {
    const query = this.#queries.get(id);
    if (!query) {
      throw new QueryRejection("QUERY_NOT_FOUND");
    }
    return query;
  }
  values(): readonly RuntimeQuery[] {
    return [...this.#queries.values()];
  }
}

function requestInput<T>(schema: Schema<T>, raw: unknown): T {
  try {
    return snapshot(schema, raw, 16384);
  } catch {
    throw new QueryRejection("INVALID_REQUEST");
  }
}

function protectedValue<T>(
  schema: Schema<T>,
  raw: unknown,
  maximum: number,
  code: "INVALID_IDENTITY_RESULT" | "INVALID_AUTHORIZATION_RESULT" | "INVALID_ROOT_RESULT",
  structure?: Readonly<JsonStructureLimits>,
): T {
  try {
    return snapshot(schema, raw, maximum, structure);
  } catch (cause) {
    throw new QueryRejection(code, { cause });
  }
}
