export type ComparisonVariant = "B" | "C" | "D";

export interface QueryTiming {
  readonly first: number | null;
  readonly full: number | null;
}

interface QueryTimelineProps {
  readonly timing: QueryTiming;
  readonly variant: ComparisonVariant;
}

function milliseconds(value: number | null): string {
  return value === null ? "—" : `${value.toFixed(1)} ms`;
}

export function QueryTimeline({ timing, variant }: QueryTimelineProps) {
  return (
    <div className="timeline">
      <div>
        <span>First cards · DOM commit</span>
        <strong id="first-ms">{milliseconds(timing.first)}</strong>
      </div>
      <div>
        <span>Full result · DOM commit</span>
        <strong id="full-ms">{milliseconds(timing.full)}</strong>
      </div>
      <div>
        <span>HTTP / auth boundaries</span>
        <strong>{variant === "D" ? "2" : "1"}</strong>
      </div>
    </div>
  );
}
