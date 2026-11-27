import { createHash } from "node:crypto";
import { plainBytes } from "../../domain/query-model.ts";
function canonical(value: unknown): string {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item: unknown) => canonical(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(Reflect.get(value, key))}`)
      .join(",")}}`;
  }
  throw new Error("INVALID_CONTROL_DTO");
}
export function commandHash(kind: string, body: unknown): string {
  if (plainBytes(body) > 16384) {
    throw new Error("CONTROL_COMMAND_LIMIT");
  }
  return createHash("sha256")
    .update(canonical([kind, body]))
    .digest("hex");
}
