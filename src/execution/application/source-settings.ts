import * as z from "zod";
import type { OperationAuthority } from "./generic-contracts.ts";
import type { Clock } from "./ports.ts";

/** What source constructors take from the engine that will own them. */
export interface SourceHost {
  readonly clock: Clock;
  readonly generation: string;
  readonly authority: OperationAuthority;
}
/** `scarce` suits a dependency that is slow, small or often down, and only optional groups. */
export type SourceProfile = "standard" | "scarce";

/**
 * The longest call that a source for a service accepts; the default stays 1,500 ms. Databases stop
 * there, because a longer call holds a connection and its transaction.
 */
export const maxServiceCallMs = 20_000;

/** Policies that only the registration of a source can choose; part of every source schema. */
export const sourcePolicyShape = {
  /** `reject_if_busy` skips an optional group at once instead of queueing its call. */
  optionalAdmission: z.enum(["queue", "reject_if_busy"]).optional(),
  /** Pauses calls to a service that keeps failing or running out of time. */
  breaker: z
    .strictObject({
      samples: z.number().int().min(1).max(1000),
      failureRatio: z.number().gt(0).max(1),
      cooldownMs: z.number().positive(),
    })
    .readonly()
    .optional(),
} as const;

type Sized = "capacity" | "rootReserve" | "maxQueuedTasks" | "maxDurationMs";
/** A configuration `C` whose sizes, and the fields `More`, have a default. */
export type WithDefaults<C, More extends PropertyKey = never> = C extends unknown
  ? Omit<C, Sized | More> &
      Partial<Pick<C, Extract<Sized | More, keyof C>>> & {
        /** Chooses the defaults; every single field still wins over it. */
        readonly profile?: SourceProfile;
      }
  : never;

const profileSchema = z.enum(["standard", "scarce"]).default("standard");
const scarce = Object.freeze({
  capacity: 2,
  rootReserve: 0,
  maxQueuedTasks: 0,
  maxDurationMs: 1500,
  failureScope: "source",
  optionalAdmission: "reject_if_busy",
  breaker: Object.freeze({ samples: 20, failureRatio: 0.5, cooldownMs: 5000 }),
} as const);

/**
 * Fills in what the host left out. The strict schema of the source checks the result, so a default
 * can never widen a limit.
 */
export function withSourceDefaults(
  options: { readonly profile?: SourceProfile; readonly capacity?: number },
  defaults: { readonly capacity: number } & Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const { profile: chosen, ...config } = options;
  const profile = profileSchema.parse(chosen);
  // Plain JavaScript hosts pass `undefined` for a setting that they do not have.
  const entries: [string, unknown][] = Object.entries(config);
  const given = Object.fromEntries(entries.filter(([, value]) => value !== undefined));
  if (profile === "scarce") {
    return { ...defaults, ...scarce, ...given };
  }
  const capacity = config.capacity ?? defaults.capacity;
  return {
    ...defaults,
    rootReserve: capacity > 1 ? Math.max(1, Math.floor(capacity / 4)) : 0,
    maxQueuedTasks: 32,
    maxDurationMs: 1500,
    ...given,
  };
}
