import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { localPostgresTarget } from "../tests/postgres/target.ts";
import { assertRunLockFree } from "./run-lock.mjs";

const port = Number(process.env.PQE_PORT ?? 9080);
if (!Number.isSafeInteger(port) || port <= 1024 || port >= 65533) {
  throw new Error("INVALID_PORT");
}

// The comparison loads the shared database; refuse while another session holds the run lock.
await assertRunLockFree();

const runtimeRoot = process.env.PQE_PRO_QUALIFICATION_SET
  ? resolve(localPostgresTarget().directory, "..")
  : resolve(".runtime");
const runtime = resolve(runtimeRoot, `nginx-${port}`);

await Promise.all([
  mkdir(`${runtime}/body`, { recursive: true }),
  mkdir(`${runtime}/proxy`, { recursive: true }),
  mkdir(`${runtime}/logs`, { recursive: true }),
]);
const template = await readFile("infra/nginx.conf.template", "utf8");
await writeFile(
  `${runtime}/nginx.conf`,
  template
    .replaceAll("__RUNTIME__", runtime)
    .replaceAll("__APP_PORT__", String(port + 1))
    .replaceAll("__PORT__", String(port)),
);
await new Promise((resolveBuild, reject) => {
  const build = spawn(process.execPath, ["scripts/build.mjs"], { stdio: "inherit" });
  build.once("exit", (code) => (code === 0 ? resolveBuild() : reject(new Error("BUILD_FAILED"))));
  build.once("error", reject);
});
const app = spawn(process.execPath, ["tests/delivery/main.ts"], {
  stdio: "inherit",
  env: { ...process.env, PQE_APP_PORT: String(port + 1), PQE_SOURCE_PORT: String(port + 2) },
});
let proxy;
let stopped = false;
const stop = () => {
  if (stopped) {
    return;
  }
  stopped = true;
  proxy?.kill("SIGQUIT");
  app.kill("SIGTERM");
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
app.once("error", (error) => {
  process.stderr.write(`${error.message}\n`);
  stop();
  process.exitCode = 1;
});
app.once("exit", (code) => {
  if (!stopped) {
    process.exitCode = code ?? 1;
    stop();
  }
});
try {
  let ready = false;
  for (let attempt = 0; attempt < 80; attempt++) {
    if (app.exitCode !== null) {
      throw new Error("APP_EXITED");
    }
    try {
      ready = (await fetch(`http://127.0.0.1:${port + 1}/health`)).ok;
    } catch {
      /* wait for owned app */
    }
    if (ready) {
      break;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  if (!ready) {
    throw new Error("APP_START_TIMEOUT");
  }
  proxy = spawn(
    process.env.PQE_NGINX_BIN ?? "nginx",
    ["-e", "stderr", "-p", `${runtime}/`, "-c", `${runtime}/nginx.conf`, "-g", "daemon off;"],
    { stdio: "inherit" },
  );
  proxy.once("error", (error) => {
    process.stderr.write(`Nginx required: ${error.message}\n`);
    process.exitCode = 1;
    stop();
  });
  proxy.once("exit", (code) => {
    if (!stopped) {
      process.exitCode = code ?? 1;
      stop();
    }
  });
  process.stdout.write(`[pqe] delivery comparison through Nginx: http://127.0.0.1:${port}\n`);
} catch (error) {
  stop();
  throw error;
}
