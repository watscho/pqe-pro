import type { Attempt, AttemptResult } from "./model.ts";
export interface BrowserInput {
  readonly attempt: Attempt;
  readonly authorization: string;
  readonly budgetMs: number;
}
export interface BrowserHarness {
  run(input: BrowserInput): Promise<AttemptResult>;
  active(): number;
}
