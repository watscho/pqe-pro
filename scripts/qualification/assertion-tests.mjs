import { spawn } from "node:child_process";
import { open, readdir, realpath, lstat } from "node:fs/promises";
import { resolve, join, relative } from "node:path";

const arguments_ = process.argv.slice(2);
if (
  arguments_.length !== 4 ||
  arguments_[0] !== "--selection" ||
  !["units", "qualification-contracts", "packed-consumers"].includes(arguments_[1]) ||
  arguments_[2] !== "--evidence"
) {
  throw new Error(
    "Use assertion-tests.mjs --selection units|qualification-contracts|packed-consumers --evidence <verification-directory>",
  );
}
const selection = arguments_[1];
const directory = resolve(arguments_[3]);
if (
  !directory.startsWith(resolve("docs/evidence/pro") + "/") ||
  (await realpath(directory)) !== directory ||
  !(await lstat(directory)).isDirectory()
) {
  throw new Error("ASSERTION_TEST_EVIDENCE_DIRECTORY");
}
const evidence = join(directory, `${selection}-assertions.jsonl`);
const reservation = await open(evidence, "wx", 0o600);
await reservation.close();
let files;
if (selection === "units") {
  files = (await readdir("tests", { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
    .map((entry) => `tests/${entry.name}`)
    .sort();
} else if (selection === "qualification-contracts") {
  files = (await readdir("tests/qualification", { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.mjs"))
    .map((entry) => `tests/qualification/${entry.name}`)
    .sort();
  files.push("tests/pro/performance/pure.test.ts");
} else {
  files = ["scripts/test-consumers.mjs"];
}
if (files.length < 1 || files.length > 256) {
  throw new Error("ASSERTION_TEST_FILE_COUNT");
}
const child = spawn(
  process.execPath,
  [
    "--test",
    "--test-concurrency=1",
    "--test-reporter=spec",
    "--test-reporter-destination=stdout",
    "--test-reporter=./scripts/qualification/assertion-reporter.mjs",
    `--test-reporter-destination=${evidence}`,
    ...files,
  ],
  { stdio: "inherit", env: process.env },
);
const code = await new Promise((accept, reject) => {
  child.once("error", reject);
  child.once("exit", (exitCode, signal) => accept(exitCode ?? (signal ? 128 : 1)));
});
const information = await lstat(evidence);
if (
  !information.isFile() ||
  information.nlink !== 1 ||
  information.size < 1 ||
  information.size > 64 * 1024 * 1024
) {
  throw new Error("ASSERTION_TEST_EVIDENCE_FILE");
}
process.stdout.write(
  `[pqe] ${selection} assertion results: ${relative(process.cwd(), evidence)}\n`,
);
process.exitCode = code;
