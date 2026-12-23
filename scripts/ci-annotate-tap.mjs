// Turns the failed tests of a TAP file into GitHub Actions error annotations, so that a failure is
// readable from the run summary without downloading logs. At most ten annotations, each bounded.
// With --summary, emits one notice with the run's counts instead, so a green run shows what ran.
import { readFile } from "node:fs/promises";

const summary = process.argv[2] === "--summary";
const lines = (await readFile(process.argv[summary ? 3 : 2], "utf8")).split("\n");
const escape = (text, limit = 1800) =>
  text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A").slice(0, limit);
if (summary) {
  // The final plan comments of node:test, for example "# tests 3" and "# pass 3".
  const counts = Object.fromEntries(
    lines
      .map((line) => /^# (tests|suites|pass|fail|cancelled|skipped|todo) (\d+)$/u.exec(line))
      .filter((match) => match !== null)
      .map((match) => [match[1], Number(match[2])]),
  );
  const text = ["tests", "pass", "fail", "cancelled", "skipped", "todo"]
    .map((name) => `${name} ${counts[name] ?? "missing"}`)
    .join(", ");
  process.stdout.write(`::notice title=${escape(process.argv[4] ?? "tests")}::${escape(text)}\n`);
  process.exit(0);
}
let emitted = 0;
for (let index = 0; index < lines.length && emitted < 10; index++) {
  const match = /^\s*not ok \d+ - (.+)$/u.exec(lines[index]);
  if (!match) {
    continue;
  }
  // The YAML block after a failure carries the error; keep its message-like lines, then the first
  // stack frames in repository code, which the line cap would otherwise cut off.
  const detail = [];
  const frames = [];
  // tests/pro/failure-diagnostic.ts defines the prefix; such a line follows its test's YAML block.
  const diagnostics = [];
  for (let next = index + 1; next < lines.length; next++) {
    if (/^\s*((not )?ok \d+ |# Subtest: )/u.test(lines[next])) {
      break;
    }
    const diagnostic = /^\s*# failure diagnostic: (.+)$/u.exec(lines[next]);
    if (diagnostic) {
      diagnostics.push(diagnostic[1].replaceAll("\\\\", "\\"));
      continue;
    }
    if (
      detail.length < 12 &&
      (/^\s*(error|code|failureType|expected|actual|operator|location|stack):?/u.test(
        lines[next],
      ) ||
        detail.length)
    ) {
      detail.push(lines[next].trim());
    }
    const frame = /(?:^|[\s(/])((?:tests|src|scripts)\/[^\s():]+:\d+:\d+)/u.exec(lines[next]);
    // The location line names the test's declaration, which the detail already shows.
    if (
      frame &&
      !/^\s*location:/u.test(lines[next]) &&
      frames.length < 4 &&
      !frames.includes(frame[1])
    ) {
      frames.push(frame[1]);
    }
  }
  if (frames.length) {
    detail.push(`frames: ${frames.join(" < ")}`);
  }
  // A parent test fails because a child failed; report only the leaves.
  if (detail.some((line) => /subtestsFailed|test(s)? failed/u.test(line))) {
    continue;
  }
  process.stdout.write(
    `::error title=${escape(match[1].slice(0, 200))}::${escape(detail.join("\n"))}\n`,
  );
  emitted++;
  for (const diagnostic of diagnostics.slice(0, 2)) {
    process.stdout.write(
      `::error title=${escape(`diagnostic: ${match[1]}`.slice(0, 200))}::${escape(diagnostic, 6000)}\n`,
    );
    emitted++;
  }
}
process.stdout.write(`[pqe] wrote ${emitted} annotation(s)\n`);
