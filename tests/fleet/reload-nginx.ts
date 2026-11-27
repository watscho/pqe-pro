import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { localPostgresTarget } from "../../src/catalog/infrastructure/local-postgres-target.ts";

const runtime = resolve(process.argv[2] ?? "");
const expectedRuntime = resolve(localPostgresTarget().directory, "..", "nginx-9680");

if (runtime !== expectedRuntime) {
  throw new Error("INVALID_PROXY_OWNER");
}

const child = spawn(
  process.env.PQE_NGINX_BIN ?? "nginx",
  ["-p", runtime + "/", "-c", runtime + "/nginx.conf", "-s", "reload"],
  { stdio: "inherit" },
);
child.once("error", () => {
  process.exitCode = 1;
});
child.once("exit", (code) => {
  process.exitCode = code ?? 1;
});
