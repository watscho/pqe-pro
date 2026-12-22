import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createServer, request, type Server } from "node:https";
import { createSecureServer, constants, type ServerHttp2Session } from "node:http2";
import type { ServerResponse } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { guardProfile } from "./profiles.mjs";
import { trustedProxyBrowser } from "./trusted-browser.ts";
import { proxyFixture, referenceProxyProtocol } from "./proxy-fixture.ts";
import { rawHttps } from "./http-client.ts";
import {
  BrowserHttpObservations,
  browserObservationSnapshot,
  browserObservationsClean,
} from "./performance/browser-http-observation.ts";

async function within<T>(pending: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("PROXY_PROTOCOL_SUPERVISOR")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

void test("isolated Chromium trusts the exact owned proxy certificate and rejects a different owned profile without TLS bypass", async () => {
  const servers: Server[] = [];
  let browser: Awaited<ReturnType<typeof trustedProxyBrowser>> | undefined;
  async function serve(profileName: "pg17" | "pg18") {
    const profile = await guardProfile(profileName);
    const server = createServer(
      {
        cert: await readFile(join(profile.directory, "server.crt")),
        key: await readFile(join(profile.directory, "server.key")),
        minVersion: "TLSv1.2",
      },
      (_request, response) => {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end(
          "<!doctype html><title>Owned TLS trust witness</title><p>Verified owned certificate</p>",
        );
      },
    );
    servers.push(server);
    server.on("clientError", (_error, socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return `https://127.0.0.1:${address.port}`;
  }
  try {
    const trusted = await serve("pg17");
    const foreign = await serve("pg18");
    browser = await trustedProxyBrowser();
    const page = await browser.context.newPage();
    const result = await page.goto(trusted, { timeout: 5000 });
    assert.equal(result?.status(), 200);
    assert.equal(await page.locator("p").textContent(), "Verified owned certificate");
    await assert.rejects(page.goto(foreign, { timeout: 5000 }), /ERR_CERT_AUTHORITY_INVALID/u);
    const directory = process.env.PQE_EVIDENCE_DIR;
    if (directory) {
      await writeFile(
        join(directory, "browser-trust.json"),
        JSON.stringify(
          {
            chromium: browser.version,
            artifact: browser.artifact,
            trust: browser.trust,
            trustedLeafAccepted: true,
            differentOwnedProfileRejected: true,
            systemTrustChanged: false,
          },
          null,
          2,
        ) + "\n",
      );
    }
  } finally {
    try {
      await browser?.close();
    } finally {
      const closed = await Promise.allSettled(
        servers.map(async (server) => {
          server.closeAllConnections();
          if (server.listening) {
            await new Promise<void>((resolve, reject) =>
              server.close((error) => {
                if (error) {
                  reject(error);
                } else {
                  resolve();
                }
              }),
            );
          }
        }),
      );
      assert.ok(closed.every((result) => result.status === "fulfilled"));
    }
  }
});

void test(
  "owned proxy multiplexes a seventh h2 request before six held responses finish and retains verified HTTP/1.1 fallback",
  { timeout: 15000 },
  async () => {
    const profile = await guardProfile("pg17");
    const ca = await readFile(join(profile.directory, "ca.crt"), "utf8");
    const held: ServerResponse[] = [];
    let markEntered: (() => void) | undefined;
    const entered = new Promise<void>((resolveEntered) => {
      markEntered = resolveEntered;
    });
    const upstreamProtocols = new Set<string>();
    let seventhArrivals = 0;
    let browser: Awaited<ReturnType<typeof trustedProxyBrowser>> | undefined;
    let proxy: Awaited<ReturnType<typeof proxyFixture>> | undefined;
    const server = createServer(
      {
        cert: await readFile(join(profile.directory, "server.crt")),
        key: await readFile(join(profile.directory, "server.key")),
        minVersion: "TLSv1.2",
      },
      (request, response) => {
        request.resume();
        upstreamProtocols.add(request.httpVersion);
        if (request.method === "POST" && request.url === "/v1/held") {
          held.push(response);
          if (held.length === 6) {
            assert.ok(markEntered);
            markEntered();
          }

          return;
        }
        if (request.method === "POST" && request.url === "/v1/seventh") {
          seventhArrivals += 1;
        }

        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
      },
    );
    server.on("clientError", (_error, socket) => socket.destroy());

    try {
      await new Promise<void>((resolveListening, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          resolveListening();
        });
      });
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const assets = resolve(".runtime/native-ssr-assets", randomUUID());
      await mkdir(assets, { recursive: true, mode: 0o700 });
      await writeFile(join(assets, "index.html"), "<!doctype html><title>Proxy protocol</title>", {
        flag: "wx",
        mode: 0o600,
      });
      const upstream = `https://127.0.0.1:${address.port}`;
      const foreign = await guardProfile("pg18");
      const wrongCa = await readFile(join(foreign.directory, "ca.crt"), "utf8");
      const untrusted = await proxyFixture(upstream, wrongCa, assets);
      try {
        const rejected = await rawHttps(untrusted.origin, "/v1/seventh", untrusted.ca, {
          body: "{}",
          format: "text",
        });
        assert.equal(rejected.status, 502);
        assert.equal(rejected.headers["x-pqe-proxy"], "nginx");
        assert.equal(seventhArrivals, 0, "A foreign upstream certificate must prevent dispatch");
      } finally {
        await untrusted.close();
      }

      proxy = await proxyFixture(upstream, ca, assets);
      const origin = proxy.origin;

      const fallback = await new Promise<string>((resolveResponse, reject) => {
        const pending = request(
          new URL("/v1/fallback", origin),
          { ca, servername: "localhost", rejectUnauthorized: true, agent: false },
          (response) => {
            response.resume();
            response.once("error", reject);
            response.once("end", () => {
              if (response.statusCode !== 200) {
                reject(new Error("PROXY_HTTP1_FALLBACK_STATUS"));
                return;
              }

              resolveResponse(response.httpVersion);
            });
          },
        );
        pending.setTimeout(1000, () => pending.destroy(new Error("PROXY_HTTP1_FALLBACK_TIMEOUT")));
        pending.once("error", reject);
        pending.end();
      });
      assert.equal(fallback, "1.1");

      browser = await trustedProxyBrowser();
      const page = await browser.context.newPage();
      await page.goto(proxy.origin, { waitUntil: "load", timeout: 5000 });
      const firstSix = page
        .evaluate(async () =>
          Promise.all(
            Array.from({ length: 6 }, async () => {
              const response = await fetch("/v1/held", {
                method: "POST",
                signal: AbortSignal.timeout(3000),
                cache: "no-store",
              });
              await response.text();
              return response.status;
            }),
          ),
        )
        .then(
          (value) => ({ value }),
          () => ({ error: "HELD_REQUEST_FAILED" }),
        );
      await within(entered, 1000);
      assert.equal(held.length, 6);

      const seventh = await page.evaluate(async () => {
        const response = await fetch("/v1/seventh", {
          method: "POST",
          signal: AbortSignal.timeout(1000),
          cache: "no-store",
        });
        await response.text();
        return response.status;
      });
      assert.equal(seventh, 200);
      assert.equal(seventhArrivals, 1);
      assert.ok(held.every((response) => !response.writableEnded));

      for (const response of held) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
      }
      assert.deepEqual(await within(firstSix, 1000), { value: [200, 200, 200, 200, 200, 200] });
      const protocols = await page.evaluate(() =>
        performance
          .getEntriesByType("resource")
          .filter((entry) => new URL(entry.name).pathname.startsWith("/v1/"))
          .map((entry) => {
            if (!(entry instanceof PerformanceResourceTiming)) {
              throw new Error("PROXY_RESOURCE_TIMING_MISSING");
            }

            return entry.nextHopProtocol;
          }),
      );
      assert.equal(protocols.length, 7);
      assert.ok(protocols.every((protocol) => protocol === referenceProxyProtocol.browser));
      assert.deepEqual([...upstreamProtocols], ["1.1"]);

      const directory = process.env.PQE_EVIDENCE_DIR;
      if (directory) {
        await writeFile(
          join(directory, "proxy-protocol.json"),
          JSON.stringify(
            {
              browser: browser.version,
              trust: browser.trust,
              proxyProtocol: referenceProxyProtocol,
              heldResponsesWhenSeventhCompleted: 6,
              browserProtocols: protocols,
              verifiedHttp1Fallback: fallback,
              upstreamProtocols: [...upstreamProtocols],
              scope: "Controlled native proxy multiplexing and verified TLS; no business workload",
            },
            null,
            2,
          ) + "\n",
          { flag: "wx", mode: 0o600 },
        );
      }
    } finally {
      for (const response of held) {
        if (!response.writableEnded) {
          response.end("{}");
        }
      }
      try {
        const closedBrowser = await Promise.allSettled([browser?.close()]);
        const closedProxy = await Promise.allSettled([proxy?.close()]);
        assert.ok(
          [...closedBrowser, ...closedProxy].every((result) => result.status === "fulfilled"),
        );
      } finally {
        server.closeAllConnections();
        if (server.listening) {
          await new Promise<void>((resolveClosed, reject) => {
            server.close((error) => (error ? reject(error) : resolveClosed()));
          });
        }
      }
    }
  },
);

void test(
  "trusted Chromium records a real HTTP2 stream failure as a bounded diagnostic without excusing its console failure",
  { timeout: 15000 },
  async () => {
    const profile = await guardProfile("pg17");
    const sessions = new Set<ServerHttp2Session>();
    const server = createSecureServer({
      cert: await readFile(join(profile.directory, "server.crt")),
      key: await readFile(join(profile.directory, "server.key")),
      minVersion: "TLSv1.2",
    });
    let browser: Awaited<ReturnType<typeof trustedProxyBrowser>> | undefined;
    let dispatches = 0;

    server.on("session", (session) => {
      sessions.add(session);
      session.once("close", () => sessions.delete(session));
      session.on("error", () => {
        // The controlled stream reset is observed independently by Chromium below.
      });
    });
    server.on("stream", (stream, headers) => {
      stream.on("error", () => {
        // The deliberate INTERNAL_ERROR reset is the test's owned transport fault.
      });
      stream.resume();

      if (headers[":path"] === "/v1/query/json" && headers[":method"] === "POST") {
        dispatches += 1;
        stream.close(constants.NGHTTP2_INTERNAL_ERROR);
        return;
      }

      stream.respond({ ":status": 200, "content-type": "text/html" });
      stream.end("<!doctype html><title>Owned network observation</title>");
    });

    try {
      await new Promise<void>((resolveListening, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          resolveListening();
        });
      });
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const origin = `https://127.0.0.1:${address.port}`;
      const observed = new BrowserHttpObservations(origin);
      const errors: "BROWSER_CONSOLE_ERROR"[] = [];
      browser = await trustedProxyBrowser();
      const page = await browser.context.newPage();
      page.on("requestfailed", (request) => {
        observed.requestFailed(request.url(), request.failure()?.errorText, performance.now());
      });
      page.on("console", (message) => {
        if (message.type() === "error" && errors.length < 32) {
          errors.push("BROWSER_CONSOLE_ERROR");
        }
      });
      await page.goto(origin, { waitUntil: "load", timeout: 5000 });
      const networkFailure = page.waitForEvent("requestfailed", {
        predicate: (request) => request.url() === origin + "/v1/query/json",
        timeout: 3000,
      });
      const failed = page.evaluate(async () => {
        try {
          await fetch("/v1/query/json", {
            method: "POST",
            body: "{}",
            signal: AbortSignal.timeout(3000),
          });
          return false;
        } catch {
          return true;
        }
      });
      const [, fetchRejected] = await Promise.all([networkFailure, failed]);
      assert.equal(fetchRejected, true);
      assert.equal(dispatches, 1);
      const snapshot = browserObservationSnapshot(errors, [observed]);
      assert.equal(snapshot.network?.[0]?.firstNonAbort?.code, "ERR_HTTP2_PROTOCOL_ERROR");
      assert.equal(snapshot.network?.[0]?.firstNonAbort?.endpoint, "/v1/query/json");
      assert.equal(snapshot.unexpectedConsoleErrors, 1);
      assert.equal(browserObservationsClean(snapshot), false);

      if (process.env.PQE_EVIDENCE_DIR) {
        await writeFile(
          join(process.env.PQE_EVIDENCE_DIR, "browser-network-failure.json"),
          JSON.stringify(
            {
              chromium: browser.version,
              artifact: browser.artifact,
              trust: browser.trust,
              fault: "controlled HTTP2 INTERNAL_ERROR stream reset",
              businessDispatches: dispatches,
              snapshot,
              scope:
                "Observation conformance only; no inference about the historical stress failure",
            },
            null,
            2,
          ) + "\n",
          { flag: "wx", mode: 0o600 },
        );
      }
    } finally {
      try {
        await browser?.close();
      } finally {
        for (const session of sessions) {
          session.destroy();
        }

        if (server.listening) {
          await within(
            new Promise<void>((resolveClosed, reject) => {
              server.close((error) => (error ? reject(error) : resolveClosed()));
            }),
            3000,
          );
        }
      }
    }
  },
);
