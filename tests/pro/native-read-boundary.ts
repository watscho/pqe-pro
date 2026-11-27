/** Final cleanup retains custody checks after cancellation; preparation may grant no next read. */
export async function checkNativeReadBoundary(input: {
  readonly signal: AbortSignal;
  readonly purpose: "preparation" | "cleanup";
  readonly checkCustody: () => Promise<void>;
}): Promise<void> {
  if (input.purpose === "preparation") {
    input.signal.throwIfAborted();
  }

  await input.checkCustody();

  if (input.purpose === "preparation") {
    input.signal.throwIfAborted();
  }
}
