/**
 * One Prometheus sample. Callers supply fixed metric names and label keys, and bounded values that
 * were validated at runtime.
 */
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
