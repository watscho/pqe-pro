export interface JsonLimits {
  readonly maxDepth: number;
  readonly maxKeys: number;
  readonly maxArrayItems: number;
  readonly maxNodes?: number;
}

/** Scan before JSON.parse so duplicate keys cannot disappear during parsing. */
export function parseBoundedJson(text: string, limits: JsonLimits): unknown {
  const bounds = [limits.maxDepth, limits.maxKeys, limits.maxArrayItems];
  if (limits.maxNodes !== undefined) {
    bounds.push(limits.maxNodes);
  }
  if (bounds.some((value) => !Number.isSafeInteger(value) || value <= 0)) {
    throw new Error("INVALID_JSON_LIMITS");
  }
  let offset = 0;
  let keys = 0;
  let nodes = 0;
  const fail = (): never => {
    throw new Error("INVALID_JSON");
  };
  const whitespace = () => {
    while (/[\t\n\r ]/u.test(text[offset] ?? "x")) {
      offset++;
    }
  };
  const string = (): string => {
    const start = offset++;
    while (offset < text.length) {
      const character = text[offset++];
      if (character === "\\") {
        offset++;
        continue;
      }
      if (character === '"') {
        const decoded: unknown = JSON.parse(text.slice(start, offset));
        return typeof decoded === "string" ? decoded : fail();
      }
    }
    return fail();
  };
  const value = (depth: number): void => {
    if (depth > limits.maxDepth || ++nodes > (limits.maxNodes ?? Number.MAX_SAFE_INTEGER)) {
      fail();
    }
    whitespace();
    const first = text[offset];
    if (first === '"') {
      string();
      return;
    }
    if (first === "{" || first === "[") {
      offset++;
      whitespace();
      const close = first === "{" ? "}" : "]";
      if (text[offset] === close) {
        offset++;
        return;
      }
      const seen = new Set<string>();
      let count = 0;
      while (offset < text.length) {
        if (first === "{") {
          if (text[offset] !== '"') {
            fail();
          }
          const key = string();
          if (seen.has(key)) {
            fail();
          }
          if (++keys > limits.maxKeys) {
            throw new Error("JSON_KEY_LIMIT");
          }
          seen.add(key);
          whitespace();
          if (text[offset++] !== ":") {
            fail();
          }
        } else if (++count > limits.maxArrayItems) {
          throw new Error("JSON_ARRAY_LIMIT");
        }
        value(depth + 1);
        whitespace();
        const delimiter = text[offset++];
        if (delimiter === close) {
          return;
        }
        if (delimiter !== ",") {
          fail();
        }
        whitespace();
      }
      fail();
    }
    const literal =
      /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/u.exec(
        text.slice(offset),
      );
    if (!literal) {
      fail();
    }
    offset += literal?.[0].length ?? 0;
  };
  value(0);
  whitespace();
  if (offset !== text.length) {
    fail();
  }
  return JSON.parse(text) as unknown;
}
