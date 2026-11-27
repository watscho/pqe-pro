type WorkOutcome<T> =
  | { readonly status: "fulfilled"; readonly value: T }
  | { readonly status: "rejected"; readonly reason: unknown };

async function observe<T>(work: () => Promise<T>): Promise<WorkOutcome<T>> {
  try {
    return { status: "fulfilled", value: await work() };
  } catch (reason) {
    return { status: "rejected", reason };
  }
}

/** Close the original inventory client without replacing its first SQL failure. */
export async function withNativeInventoryClient<T>(input: {
  readonly work: () => Promise<T>;
  readonly close: () => Promise<void>;
  readonly transportFailed: () => boolean;
}): Promise<T> {
  const work = await observe(input.work);
  const close = await observe(input.close);
  const cleanupFailures: unknown[] = [];

  if (close.status === "rejected") {
    cleanupFailures.push(close.reason);
  }

  try {
    if (input.transportFailed() && work.status === "fulfilled") {
      cleanupFailures.push(new Error("CONTROL_V6_NATIVE_CLIENT_TRANSPORT_FAILED"));
    }
  } catch (error) {
    cleanupFailures.push(error);
  }

  if (work.status === "rejected") {
    if (cleanupFailures.length > 0) {
      throw new AggregateError(
        [work.reason, ...cleanupFailures],
        "CONTROL_V6_NATIVE_INVENTORY_AND_CLEANUP_FAILED",
        { cause: work.reason },
      );
    }

    throw work.reason;
  }

  if (cleanupFailures.length === 1) {
    throw cleanupFailures[0];
  }

  if (cleanupFailures.length > 1) {
    throw new AggregateError(cleanupFailures, "CONTROL_V6_NATIVE_INVENTORY_CLEANUP_FAILED", {
      cause: cleanupFailures[0],
    });
  }

  return work.value;
}
