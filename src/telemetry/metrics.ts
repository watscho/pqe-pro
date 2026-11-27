export const durationBucketsSeconds = Object.freeze([
  0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.4, 0.8, 1.5, 3, 5,
]);

export function increment(counts: Map<string, number>, key: string): void {
  counts.set(key, Math.min(Number.MAX_SAFE_INTEGER, (counts.get(key) ?? 0) + 1));
}

/** Callers supply fixed metric names/label keys and runtime-validated bounded values. */
export function metricLine(
  name: string,
  labels: Readonly<Record<string, string>>,
  value: number,
): string {
  const encoded = Object.entries(labels)
    .map(
      ([key, label]) =>
        `${key}="${label.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"')}"`,
    )
    .join(",");
  return `${name}${encoded ? `{${encoded}}` : ""} ${value}`;
}

export class Histogram {
  #counts = durationBucketsSeconds.map(() => 0);
  #count = 0;
  #sum = 0;

  observe(seconds: number): void {
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > 86400) {
      throw new Error("INVALID_HISTOGRAM_OBSERVATION");
    }
    if (this.#count === Number.MAX_SAFE_INTEGER) {
      return;
    }
    this.#count++;
    this.#sum = Math.min(Number.MAX_VALUE, this.#sum + seconds);
    for (let index = 0; index < durationBucketsSeconds.length; index++) {
      const upper = durationBucketsSeconds[index];
      if (upper !== undefined && seconds <= upper) {
        this.#counts[index] = (this.#counts[index] ?? 0) + 1;
      }
    }
  }

  lines(name: string, labels: Readonly<Record<string, string>>): string[] {
    return [
      ...durationBucketsSeconds.map((upper, index) =>
        metricLine(`${name}_bucket`, { ...labels, le: String(upper) }, this.#counts[index] ?? 0),
      ),
      metricLine(`${name}_bucket`, { ...labels, le: "+Inf" }, this.#count),
      metricLine(`${name}_sum`, labels, this.#sum),
      metricLine(`${name}_count`, labels, this.#count),
    ];
  }
}
