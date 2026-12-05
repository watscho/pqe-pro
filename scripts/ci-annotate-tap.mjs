// Turns the failed tests of a TAP file into GitHub Actions error annotations, so that a failure is
// readable from the run summary without downloading logs. At most ten annotations, each bounded.
import { readFile } from "node:fs/promises";

const lines = (await readFile(process.argv[2], "utf8")).split("\n");
const escape = (text) =>
  text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A").slice(0, 1800);
let emitted = 0;
for (let index = 0; index < lines.length && emitted < 10; index++) {
  const match = /^\s*not ok \d+ - (.+)$/u.exec(lines[index]);
  if (!match) {
    continue;
  }
  // The YAML block after a failure carries the error; keep its message-like lines.
  const detail = [];
  for (let next = index + 1; next < lines.length && detail.length < 12; next++) {
    if (/^\s*(not )?ok \d+ /u.test(lines[next])) {
      break;
    }
    if (
      /^\s*(error|code|failureType|expected|actual|operator|location|stack):?/u.test(lines[next]) ||
      detail.length
    ) {
      detail.push(lines[next].trim());
    }
  }
  // A parent test fails because a child failed; report only the leaves.
  if (detail.some((line) => /subtestsFailed|test(s)? failed/u.test(line))) {
    continue;
  }
  process.stdout.write(
    `::error title=${escape(match[1].slice(0, 200))}::${escape(detail.join("\n"))}\n`,
  );
  emitted++;
}
process.stdout.write(`[pqe] annotated ${emitted} failed test(s)\n`);
