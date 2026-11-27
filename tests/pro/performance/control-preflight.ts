import { z } from "zod";

const operationCount = z.number().int().nonnegative();

const controlOperationsSchema = z.strictObject({
  acquiring: operationCount,
  running: operationCount,
  debt: operationCount,
  unidentified: operationCount,
});

export function controlPreflight(raw: unknown) {
  const operations = controlOperationsSchema.parse(raw);
  const clean = Object.values(operations).every((value) => value === 0);

  return { operations, clean };
}
