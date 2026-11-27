import { performance } from "node:perf_hooks";
import type { Clock } from "../application/ports.ts";

const maximumNativeTimerDelayMs = 2_147_483_647;

export const systemClock: Clock = Object.freeze({
  now: () => performance.now(),
  schedule(callback: () => void, ms: number) {
    if (!Number.isFinite(ms)) {
      throw new RangeError("INVALID_TIMER_DELAY");
    }

    const dueAtMs = performance.now() + Math.max(0, ms);

    if (!Number.isFinite(dueAtMs)) {
      throw new RangeError("INVALID_TIMER_DELAY");
    }

    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const arm = () => {
      const remainingMs = dueAtMs - performance.now();
      const nativeDelayMs = Math.min(
        maximumNativeTimerDelayMs,
        Math.max(1, Math.ceil(remainingMs)),
      );

      timer = setTimeout(wake, nativeDelayMs);
    };

    const wake = () => {
      timer = undefined;

      if (stopped) {
        return;
      }

      if (performance.now() < dueAtMs) {
        arm();

        return;
      }

      stopped = true;
      callback();
    };

    arm();

    return () => {
      if (stopped) {
        return;
      }

      stopped = true;

      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
  },
});
