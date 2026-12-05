// Builds nothing: run `npm run build` first. Starts the server with a throwaway certificate, runs the
// Node client and the server-side React render against it, then stops the server and checks that it
// drained cleanly. Every child runs on the same Node binary as this script. Needs `openssl`.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const dist = (name) => join(root, "dist", name);
const directory = await mkdtemp(join(tmpdir(), "pqe-example-board-"));
const cert = join(directory, "cert.pem");
const key = join(directory, "key.pem");
let server;

/** Resolves with the first stdout line matching `pattern`, or rejects after `timeoutMs`. */
function waitForLine(child, pattern, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffered = "";
    const timer = setTimeout(() => {
      child.stdout.off("data", onData);
      reject(new Error(`no line matching ${pattern} within ${timeoutMs} ms`));
    }, timeoutMs);
    const onData = (chunk) => {
      buffered += chunk;
      const match = pattern.exec(buffered);
      if (match) {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        resolve(match);
      }
    };
    child.stdout.on("data", onData);
  });
}

try {
  await run("openssl", [
    "req",
    "-x509",
    // RSA rather than EC: the LibreSSL curl that macOS ships fails TLS 1.3 with an EC certificate.
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=127.0.0.1",
    "-addext",
    "subjectAltName=IP:127.0.0.1,DNS:localhost",
    "-keyout",
    key,
    "-out",
    cert,
  ]);

  server = spawn(process.execPath, [dist("server.js")], {
    env: { ...process.env, TLS_CERT_FILE: cert, TLS_KEY_FILE: key, PORT: "0", CATALOG_PORT: "0" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  server.stdout.setEncoding("utf8");
  const exited = new Promise((resolve) =>
    server.once("exit", (code, signal) => resolve({ code, signal })),
  );
  const [, origin] = await waitForLine(server, /^ready (https:\/\/\S+)$/mu, 15000);

  const client = await run(process.execPath, [dist("client.js"), origin], {
    env: { ...process.env, NODE_EXTRA_CA_CERTS: cert },
    timeout: 15000,
  });
  const result = JSON.parse(client.stdout);
  assert.equal(result.status, "complete", client.stdout);
  assert.equal(result.error, null);
  assert.deepEqual(result.statuses, ["running", "complete"]);
  assert.deepEqual(
    result.items.map((item) => item.id),
    ["main-1", "main-2", "main-3"],
  );
  assert.equal(result.patches.length, 1);
  assert.equal(result.patches[0].group, "activity");
  assert.deepEqual(
    result.patches[0].items.map((row) => [row.id, row.result.status]),
    [
      ["main-1", "ready"],
      ["main-2", "ready"],
      ["main-3", "ready"],
    ],
  );
  assert.equal(result.completion.type, "complete");

  const render = await run(process.execPath, [dist("render.js")], { timeout: 15000 });
  assert.match(
    render.stdout,
    /^<section><button>Load<\/button><p role="status">idle<\/p><ul><\/ul><\/section>/u,
  );

  const stopping = waitForLine(server, /^stopped$/mu, 10000);
  server.kill("SIGTERM");
  await stopping;
  assert.deepEqual(await exited, { code: 0, signal: null });
  server = undefined;
  console.log(`example board smoke passed on Node ${process.versions.node}`);
} finally {
  server?.kill("SIGKILL");
  await rm(directory, { recursive: true, force: true });
}
