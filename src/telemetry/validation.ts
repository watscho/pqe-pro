/** No schema evaluation may invoke accessors or traverse exotic caller objects. */
export function plainFields(value: unknown, maxKeys: number): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return false;
  }
  const keys = Reflect.ownKeys(value);
  return (
    keys.length <= maxKeys &&
    keys.every((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return typeof key === "string" && descriptor !== undefined && "value" in descriptor;
    })
  );
}
export function plainTelemetryTree(value: unknown): boolean {
  let nodes = 0;
  function visit(item: unknown, depth: number): boolean {
    if (++nodes > 512 || depth > 4) {
      return false;
    }
    if (
      item === null ||
      item === undefined ||
      typeof item === "string" ||
      typeof item === "number" ||
      typeof item === "boolean"
    ) {
      return true;
    }
    if (Array.isArray(item)) {
      if (
        Object.getPrototypeOf(item) !== Array.prototype ||
        item.length > 64 ||
        Reflect.ownKeys(item).length !== item.length + 1
      ) {
        return false;
      }
      for (let index = 0; index < item.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(item, String(index));
        if (!descriptor || !("value" in descriptor) || !visit(descriptor.value, depth + 1)) {
          return false;
        }
      }
      return true;
    }
    if (!plainFields(item, 32)) {
      return false;
    }
    for (const key of Object.keys(item)) {
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (!descriptor || !("value" in descriptor) || !visit(descriptor.value, depth + 1)) {
        return false;
      }
    }
    return true;
  }
  try {
    return visit(value, 0);
  } catch {
    return false;
  }
}
