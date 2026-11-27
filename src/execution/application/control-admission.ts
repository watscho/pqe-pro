import type { ControlCommand } from "../domain/control-contracts.ts";

const cleanupKinds = Object.freeze(["cancel", "probe"] as const);

function isPhysicalCleanupIntent(command: ControlCommand): boolean {
  if (command.kind !== "begin" || command.body.intent !== undefined) {
    return false;
  }

  const { generation, operationId, sourceId } = command.body;

  for (const kind of cleanupKinds) {
    const sourceSuffix = "." + kind;
    const operationPrefix = generation + ":" + kind + ":";

    if (
      sourceId.length <= sourceSuffix.length ||
      !sourceId.endsWith(sourceSuffix) ||
      !operationId.startsWith(operationPrefix)
    ) {
      continue;
    }

    const sequence = operationId.slice(operationPrefix.length);

    return /^[1-9][0-9]{0,15}$/u.test(sequence) && Number.isSafeInteger(Number(sequence));
  }

  return false;
}

/** Commands needed to settle existing physical ownership use reserved admission. */
export function isOwnershipBookkeeping(command: ControlCommand): boolean {
  return (
    command.kind === "acquired" || command.kind === "settle" || isPhysicalCleanupIntent(command)
  );
}
