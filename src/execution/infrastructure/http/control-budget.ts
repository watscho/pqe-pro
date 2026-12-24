import * as z from "zod";

export const controlTaskBudgetHeader = "x-pqe-task-budget-ms";

const budgetSchema = z
  .string()
  .max(16)
  .regex(/^(?:0|[1-9][0-9]{0,15})$/u)
  .refine((value) => String(Number(value)) === value)
  .transform((value) => Number(value))
  .pipe(z.number().int().min(0).max(Number.MAX_SAFE_INTEGER));

/** Relative monotonic budget; neither a wall-clock timestamp nor an admission authorization. */
export function encodeControlTaskBudget(deadline: number, now: number): string {
  if (!Number.isFinite(deadline) || !Number.isFinite(now)) {
    throw new Error("INVALID_CONTROL_TASK_BUDGET");
  }

  const remaining = Math.max(0, Math.floor(deadline - now));
  if (!Number.isSafeInteger(remaining)) {
    throw new Error("INVALID_CONTROL_TASK_BUDGET");
  }

  return String(remaining);
}

export function parseControlTaskBudget(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  return budgetSchema.parse(value);
}
