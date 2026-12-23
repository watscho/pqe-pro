import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, realpath } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve, sep } from "node:path";
import { setTimeout } from "node:timers/promises";
import { Agent } from "node:https";
import { isCiComponentMode } from "../../scripts/qualification/docker-host.mjs";
import { boundedHttps } from "../../src/execution/infrastructure/http/bounded-https.ts";
import { systemClock } from "../../src/execution/infrastructure/clock.ts";
import { guardProfile } from "./profiles.mjs";

export const referenceProxyProtocol = Object.freeze({
  browser: "h2",
  upstream: "http/1.1",
  maximumConcurrentStreams: 128,
} as const);

async function unusedPort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const address = listener.address();
  assert.ok(address && typeof address === "object");
  await new Promise<void>((resolve, reject) =>
    listener.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

/** Owned local Nginx process; TLS is verified on the upstream application hop. */
export async function proxyFixture(upstream: string, ca: string, assetsDirectory?: string) {
  assert.match(upstream, /^https:\/\/127\.0\.0\.1:[0-9]+$/u);
  const defaultAssets = resolve("artifacts/reference-browser");
  const assets = await realpath(assetsDirectory ?? defaultAssets);
  assert.ok(
    assets === defaultAssets || assets.startsWith(resolve(".runtime/native-ssr-assets") + sep),
  );
  assert.doesNotMatch(assets, /["\r\n]/u);
  const profile = await guardProfile("pg17");
  const proxyCa = await readFile(join(profile.directory, "ca.crt"), "utf8");
  const directory = resolve(".runtime/proxy-components", randomUUID());
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await mkdir(join(directory, "body"));
  await mkdir(join(directory, "proxy"));
  await writeFile(join(directory, "ca.crt"), ca, { mode: 0o600 });
  const port = await unusedPort();
  const config = `worker_processes 1;
pid "${directory}/nginx.pid";
error_log "${directory}/error.log" ${isCiComponentMode() ? "info" : "warn"};
events { worker_connections 256; }
http {
    access_log off;
    client_body_temp_path "${directory}/body";
    proxy_temp_path "${directory}/proxy";
    fastcgi_temp_path "${directory}/fastcgi";
    uwsgi_temp_path "${directory}/uwsgi";
    scgi_temp_path "${directory}/scgi";
    client_max_body_size 16k;
    client_header_timeout 2s;
    client_body_timeout 2s;
    send_timeout 2s;
    gzip off;
    types { text/html html; text/css css; application/javascript js; }
    server {
        listen 127.0.0.1:${port} ssl;
        http2 on;
        http2_max_concurrent_streams ${referenceProxyProtocol.maximumConcurrentStreams};
        server_name localhost;
        ssl_certificate "${profile.directory}/server.crt";
        ssl_certificate_key "${profile.directory}/server.key";
        ssl_protocols TLSv1.2 TLSv1.3;
        root "${assets}";
        location = /favicon.ico { return 204; }
        location ^~ /metrics { return 404; }
        location /v1/ {
            proxy_pass ${upstream};
            proxy_http_version 1.1;
            proxy_set_header Host localhost;
            proxy_set_header Connection "";
            proxy_ssl_name localhost;
            proxy_ssl_server_name on;
            proxy_ssl_verify on;
            proxy_ssl_trusted_certificate "${directory}/ca.crt";
            proxy_buffering off;
            proxy_cache off;
            proxy_next_upstream off;
            proxy_connect_timeout 1s;
            proxy_read_timeout 3s;
            proxy_send_timeout 3s;
            add_header X-PQE-Proxy nginx always;
        }
        location / { try_files $uri $uri/ =404; }
    }
}
`;
  await writeFile(join(directory, "nginx.conf"), config, { flag: "wx", mode: 0o600 });
  const child = spawn(
    process.env.PQE_NGINX_BIN ?? "nginx",
    [
      "-e",
      "stderr",
      "-p",
      `${directory}/`,
      "-c",
      join(directory, "nginx.conf"),
      "-g",
      "daemon off;",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let processError: Error | undefined;
  let diagnostics = "";
  child.once("error", (error) => {
    processError = error;
  });
  child.stderr.on("data", (chunk: Buffer) => {
    diagnostics = (diagnostics + chunk.toString("utf8")).slice(-8192);
  });
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const agent = new Agent({ keepAlive: false, maxSockets: 1 });
  const origin = `https://127.0.0.1:${port}`;

  try {
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      if (processError || child.exitCode !== null) {
        throw new Error(`OWNED_NGINX_START_FAILED: ${diagnostics}`, { cause: processError });
      }
      try {
        await boundedHttps({
          url: new URL("/v1/query/json", origin),
          ca: proxyCa,
          method: "POST",
          token: "",
          input: {},
          maxBytes: 4096,
          signal: new AbortController().signal,
          deadline: systemClock.now() + 100,
          clock: systemClock,
          agent,
        });
      } catch {
        // Readiness is the owned listening socket, not an authenticated business request.
      }
      const pid = await readFile(join(directory, "nginx.pid"), "utf8").catch(() => "");
      if (pid.trim() === String(child.pid)) {
        ready = true;
        break;
      }
      await setTimeout(10);
    }
    assert.equal(ready, true, "Owned Nginx must publish its exact master PID");
  } catch (error) {
    child.kill("SIGQUIT");
    await exited;
    throw error;
  } finally {
    agent.destroy();
  }

  return {
    origin,
    ca: proxyCa,
    directory,
    /** The last connection-level messages; hosted CI records them at the info level. */
    async errorLog() {
      const log = await readFile(join(directory, "error.log"), "utf8").catch(() => "");
      return log.split("\n").filter(Boolean).slice(-12);
    },
    async close() {
      child.kill("SIGQUIT");
      await exited;
      assert.equal(child.exitCode, 0, "Owned Nginx workers must exit before application shutdown");
    },
  };
}
