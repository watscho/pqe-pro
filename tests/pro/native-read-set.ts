/** Every read settles before its owner's observations or original first failure are returned. */
export function observeNativeReadSet<const Values extends readonly unknown[]>(reads: {
  readonly [Index in keyof Values]: Promise<Values[Index]>;
}): Promise<Values>;
export async function observeNativeReadSet(
  reads: readonly Promise<unknown>[],
): Promise<readonly unknown[]> {
  const outcomes = await Promise.allSettled(reads);
  const values: unknown[] = [];
  let firstFailure: { readonly reason: unknown } | undefined;

  for (const outcome of outcomes) {
    if (outcome.status === "rejected") {
      firstFailure ??= { reason: outcome.reason };
      continue;
    }

    values.push(outcome.value);
  }

  if (firstFailure) {
    throw firstFailure.reason;
  }

  return values;
}
