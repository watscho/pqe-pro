export interface JsonStructureLimits {
  readonly maxDepth: number;
  readonly maxKeys: number;
  readonly maxArrayItems: number;
  readonly maxNodes: number;
}

/** Logical values have the same bound in C, B, D and SSR, independent of their envelope. */
export const publicValueStructure: Readonly<JsonStructureLimits> = Object.freeze({
  maxDepth: 6,
  maxKeys: 64,
  maxArrayItems: 200,
  maxNodes: 256,
});

/** Compact JSON spends two bytes per node and five per object key at least, so a byte limit bounds both. */
export function valueStructureWithin(
  bytes: number,
): Pick<JsonStructureLimits, "maxNodes" | "maxKeys"> {
  return {
    maxNodes: Math.min(publicValueStructure.maxNodes, Math.ceil((bytes + 1) / 2)),
    maxKeys: Math.min(publicValueStructure.maxKeys, Math.ceil(bytes / 5)),
  };
}

export const internalDtoStructure: Readonly<JsonStructureLimits> = Object.freeze({
  maxDepth: 12,
  maxKeys: 32768,
  maxArrayItems: 4096,
  maxNodes: 131072,
});

/**
 * What a source may answer for a page or a group. It does not follow the requested rows: a card with
 * one row may read a list of two hundred orders to count them.
 */
export const sourceAnswerStructure: Readonly<JsonStructureLimits> = Object.freeze({
  maxDepth: 12,
  maxKeys: 4096,
  maxArrayItems: 200,
  maxNodes: 16384,
});

export const preparationStructure: Readonly<JsonStructureLimits> = Object.freeze({
  maxDepth: 8,
  maxKeys: 1024,
  maxArrayItems: 200,
  maxNodes: 4096,
});

/** All public formats fit depth 12, including the deepest D/SSR value at depth six. */
export function publicEnvelopeStructure(
  pageSize: number,
  groupCount: number,
  format: "event" | "snapshot" | "enrichment",
): Readonly<JsonStructureLimits> {
  if (
    !Number.isSafeInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > 50 ||
    !Number.isSafeInteger(groupCount) ||
    groupCount < 0 ||
    groupCount > 4
  ) {
    throw new Error("INVALID_PUBLIC_STRUCTURE_PLAN");
  }
  const event = format === "event";
  const copies = event ? 1 : groupCount + (format === "snapshot" ? 1 : 0);
  return Object.freeze({
    maxDepth: event ? 10 : 12,
    maxKeys: 256 + pageSize * copies * (publicValueStructure.maxKeys + 4),
    maxArrayItems: publicValueStructure.maxArrayItems,
    maxNodes: 512 + pageSize * copies * (publicValueStructure.maxNodes + 8),
  });
}
