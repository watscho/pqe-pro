import { attemptAt, waitUntil, type Attempt, type WindowPlan } from "./model.ts";

interface OfferingOwner {
  now(): number;
  pause(milliseconds: number): Promise<void>;
  stopped(): boolean;
  offer(attempt: Attempt): Promise<void>;
}

/** Stop future offers only; the caller continues to own every accepted attempt and cleanup. */
export async function offerWindow(
  plan: WindowPlan,
  startedAt: number,
  owner: OfferingOwner,
): Promise<void> {
  const total = plan.durationSeconds * plan.rate;

  for (let index = 0; index < total; index++) {
    if (owner.stopped()) {
      return;
    }

    const attempt = attemptAt(plan, index);
    await owner.pause(Math.max(0, startedAt + attempt.dueMs - owner.now()));

    if (owner.stopped()) {
      return;
    }

    await owner.offer(attempt);
  }

  if (!owner.stopped()) {
    await waitUntil(
      startedAt + plan.durationSeconds * 1000,
      () => owner.now(),
      (milliseconds) => owner.pause(milliseconds),
    );
  }
}
