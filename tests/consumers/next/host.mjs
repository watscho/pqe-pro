import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const cli = resolve("node_modules/next/dist/bin/next");
const environment = {
  ...process.env,
  NEXT_TELEMETRY_DISABLED: "1",
  NO_COLOR: "1",
};

/**
 * An application directory with real copies of the built packages, as npm installs them. It lies
 * inside the repository, because Turbopack refuses modules from outside of its root.
 */
export async function createApp(source) {
  await mkdir(".cache", { recursive: true });
  const directory = await mkdtemp(resolve(".cache/next-app-"));
  await cp(source, directory, { recursive: true });
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify({ name: "pqe-next-test", type: "module", private: true }),
  );
  for (const entry of await readdir("packages", { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const target = join(directory, "node_modules/@pqe-pro", entry.name);
      for (const part of ["package.json", "dist"]) {
        await cp(resolve("packages", entry.name, part), join(target, part), { recursive: true });
      }
    }
  }
  return {
    directory,
    async build(bundler, env = {}) {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [cli, "build", `--${bundler}`],
        {
          cwd: directory,
          env: { ...environment, ...env, NODE_ENV: "production" },
          timeout: 120000,
        },
      );
      return stdout;
    },
    /** Runs `next start`, or `next dev` with the given bundler. */
    start: (env = {}, developmentBundler = undefined) =>
      startServer(directory, env, developmentBundler),
    remove: () => rm(directory, { recursive: true, force: true }),
  };
}

async function startServer(cwd, env, developmentBundler) {
  const command = developmentBundler ? ["dev", `--${developmentBundler}`] : ["start"];
  const server = spawn(process.execPath, [cli, ...command, "-H", "127.0.0.1", "-p", "0"], {
    cwd,
    env: { ...environment, ...env, NODE_ENV: developmentBundler ? "development" : "production" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(server, "exit").then(([code]) => code);
  let output = "";
  const ready = Promise.withResolvers();
  for (const stream of [server.stdout, server.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (text) => {
      output += text;
      const address = /http:\/\/127\.0\.0\.1:\d+/u.exec(output);
      if (address && output.includes("Ready")) {
        ready.resolve(address[0]);
      }
    });
  }
  const timer = setTimeout(() => ready.reject(new Error("NEXT_LISTEN_TIMEOUT")), 30000);
  void exited.then(() => ready.reject(new Error(`NEXT_STOPPED\n${output}`)));
  try {
    const origin = await ready.promise;
    return {
      origin,
      exited,
      /**
       * Asserts that the server printed the text. It may arrive after the answer to the request that
       * printed it, or after the exit, because a pipe and a socket have no common order.
       */
      async printed(pattern) {
        const deadline = performance.now() + 5000;
        while (!pattern.test(output) && performance.now() < deadline) {
          await sleep(10);
        }
        assert.match(output, pattern);
      },
      /** The exit code after a normal request to stop. */
      stop() {
        server.kill("SIGTERM");
        return exited;
      },
    };
  } catch (error) {
    server.kill("SIGKILL");
    await exited;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
