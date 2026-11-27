import { types } from "node:util";
import { z, ZodRealError } from "zod";

const parseErrorPrototype: unknown = Object.getPrototypeOf(new ZodRealError([]));
const issueCodes = new Set<string>([
  "invalid_type",
  "too_big",
  "too_small",
  "invalid_format",
  "not_multiple_of",
  "unrecognized_keys",
  "invalid_union",
  "invalid_key",
  "invalid_element",
  "invalid_value",
  "custom",
]);
const maximumItems = 8;

function inspectable(value: unknown): value is object {
  return typeof value === "object" && value !== null && !types.isProxy(value);
}

function ownData(value: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);

  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

function boundedPath(value: unknown): string[] | undefined {
  if (!inspectable(value) || !Array.isArray(value)) {
    return undefined;
  }

  const path: string[] = [];

  for (let index = 0; index < Math.min(value.length, maximumItems); index++) {
    const part = ownData(value, index);

    if (typeof part === "string" && /^[A-Za-z0-9_]{1,64}$/u.test(part)) {
      path.push(part);
    }
  }

  return path;
}

/** Project the pinned local Zod error shape without its custom instance check or input methods. */
export function sanitizedSchemaFailure(error: unknown) {
  if (!inspectable(error)) {
    return undefined;
  }

  const prototype: unknown = Object.getPrototypeOf(error);

  if (prototype !== parseErrorPrototype && prototype !== z.ZodError.prototype) {
    return undefined;
  }

  const input = ownData(error, "issues");

  if (!inspectable(input) || !Array.isArray(input)) {
    return undefined;
  }

  const issues: { code: string; path: string[] }[] = [];

  for (let index = 0; index < Math.min(input.length, maximumItems); index++) {
    const issue = ownData(input, index);

    if (!inspectable(issue)) {
      return undefined;
    }

    const code = ownData(issue, "code");
    const path = boundedPath(ownData(issue, "path"));

    if (typeof code !== "string" || !issueCodes.has(code) || path === undefined) {
      return undefined;
    }

    issues.push({ code, path });
  }

  return { code: "METRIC_VALIDATION_FAILED" as const, issues };
}
