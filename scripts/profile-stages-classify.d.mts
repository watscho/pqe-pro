/** The parts of a V8 processor profile that the summary reads. */
export interface ProcessorProfile {
  readonly nodes: readonly {
    readonly id: number;
    readonly callFrame: {
      readonly functionName: string;
      readonly url: string;
      readonly lineNumber: number;
    };
    readonly children?: readonly number[];
  }[];
  readonly samples: readonly number[];
  readonly timeDeltas: readonly number[];
}
export interface ProfileSummary {
  readonly busyMs: number;
  readonly stages: Readonly<Record<string, number>>;
  readonly checks: Readonly<Record<string, number>>;
  readonly functions: Readonly<Record<string, number>>;
}
export function summarizeProfile(profile: ProcessorProfile): ProfileSummary;
