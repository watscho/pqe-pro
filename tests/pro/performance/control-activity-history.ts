import { z } from "zod";
import { captureControlActivity, controlActivitySchema } from "./controller-failure.ts";

const resultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("captured"), value: controlActivitySchema }),
  z.strictObject({
    status: z.enum(["capture_failed", "validation_failed"]),
    value: z.null(),
  }),
]);
const frameSchema = z.strictObject({
  sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  recordedAtUnixMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  elapsedMs: z.number().nonnegative().max(Number.MAX_SAFE_INTEGER),
  result: resultSchema,
});
const historySchema = z.array(frameSchema).max(32);
type Frame = z.infer<typeof frameSchema>;

/** A timer-free observer; offered traffic requests samples and close owns the original read. */
export class ControlActivityHistory {
  readonly #read: () => Promise<unknown>;
  readonly #now: () => number;
  readonly #frames: Frame[] = [];
  #pending: Promise<void> | undefined;
  #sequence = 0;
  #closed = false;
  #failed = false;

  constructor(read: () => Promise<unknown>, now: () => number = () => performance.now()) {
    this.#read = read;
    this.#now = now;
  }

  requestSample(): void {
    if (this.#closed || this.#pending) {
      return;
    }

    const started = this.#now();
    const pending = captureControlActivity(this.#read).then((result) => {
      const frame = frameSchema.parse({
        sequence: ++this.#sequence,
        recordedAtUnixMs: Date.now(),
        elapsedMs: this.#now() - started,
        result,
      });

      this.#frames.push(frame);
      if (this.#frames.length > 32) {
        this.#frames.shift();
      }
    });
    this.#pending = pending;

    void pending.then(
      () => {
        this.#pending = undefined;
      },
      () => {
        this.#failed = true;
        this.#pending = undefined;
      },
    );
  }

  snapshot() {
    this.#assertHealthy();

    return historySchema.parse(this.#frames);
  }

  async publish(
    stage: "first_attempt" | "sampler_failure" | "final",
    append: (
      record: Frame & {
        readonly type: "control_activity_frame";
        readonly stage: "first_attempt" | "sampler_failure" | "final";
      },
    ) => Promise<void>,
  ): Promise<void> {
    for (const frame of this.snapshot()) {
      await append({ type: "control_activity_frame", stage, ...frame });
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#pending?.catch(() => undefined);
    this.#assertHealthy();
  }

  #assertHealthy(): void {
    if (this.#failed) {
      throw new Error("CONTROL_ACTIVITY_HISTORY_FAILED");
    }
  }
}
