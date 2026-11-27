import { relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(import.meta.dirname, "../..");

/** Persist only assertion identity and outcome; exception bodies never enter this index. */
export function assertionRecord(event, root = projectRoot) {
  if (event?.type !== "test:pass" && event?.type !== "test:fail") {
    return undefined;
  }
  const data = event.data;
  if (
    !data ||
    typeof data.file !== "string" ||
    typeof data.name !== "string" ||
    data.name.length < 1 ||
    data.name.length > 512 ||
    !Number.isSafeInteger(data.nesting) ||
    data.nesting < 0 ||
    data.nesting > 64
  ) {
    throw new Error("ASSERTION_REPORT_METADATA");
  }
  const source = data.file.startsWith("file:") ? fileURLToPath(data.file) : data.file;
  const file = relative(root, resolve(root, source));
  if (
    !file ||
    isAbsolute(file) ||
    file.split("/").some((part) => ["", ".", ".."].includes(part)) ||
    file.includes("\\") ||
    file.length > 1024
  ) {
    throw new Error("ASSERTION_REPORT_SOURCE");
  }
  let status = event.type === "test:pass" ? "passed" : "failed";
  if (data.skip !== undefined && data.skip !== false) {
    status = "skipped";
  } else if (data.todo !== undefined && data.todo !== false) {
    status = "todo";
  }
  return { version: 1, event: event.type, file, name: data.name, status, nesting: data.nesting };
}

export default async function* assertionReporter(events) {
  let records = 0;
  for await (const event of events) {
    const record = assertionRecord(event);
    if (!record) {
      continue;
    }
    records += 1;
    if (records > 32768) {
      throw new Error("ASSERTION_REPORT_COUNT");
    }
    yield JSON.stringify(record) + "\n";
  }
  if (records === 0) {
    throw new Error("ASSERTION_REPORT_EMPTY");
  }
}
