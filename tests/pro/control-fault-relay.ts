import assert from "node:assert/strict";
import { Agent, createServer } from "node:https";
import type { IncomingMessage } from "node:http";
import { networkInterfaces } from "node:os";
import { z } from "zod";
import {
  executeQualificationFile as execute,
  isCiComponentMode,
} from "../../scripts/qualification/docker-host.mjs";
import type { Clock } from "../../src/execution/application/ports.ts";
import {
  controlCommandSchema,
  type ControlCommand,
} from "../../src/execution/domain/control-contracts.ts";
import { boundedHttps } from "../../src/execution/infrastructure/http/bounded-https.ts";
import {
  controlTaskBudgetHeader,
  encodeControlTaskBudget,
  parseControlTaskBudget,
} from "../../src/execution/infrastructure/http/control-budget.ts";
import { systemClock } from "../../src/execution/infrastructure/clock.ts";
import { parseBoundedJson } from "../../src/shared/application/bounded-json.ts";

type CommandKind = ControlCommand["kind"];

const privateAddress = z.ipv4().regex(/^(?:10\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|192\.168\.)/u);
const defaultBridge = z.tuple([
  z.object({
    Name: z.literal("bridge"),
    Driver: z.literal("bridge"),
    Options: z.object({ "com.docker.network.bridge.name": z.literal("docker0") }),
    IPAM: z.object({ Config: z.tuple([z.object({ Gateway: privateAddress })]) }),
  }),
]);

export function verifiedControlRelayGateway(
  raw: unknown,
  localAddresses: readonly string[],
): string {
  const gateway = defaultBridge.parse(raw)[0].IPAM.Config[0].Gateway;
  assert.ok(localAddresses.includes(gateway), "CONTROL_RELAY_GATEWAY_NOT_LOCAL");
  return gateway;
}

async function componentGateway() {
  if (!isCiComponentMode()) {
    return undefined;
  }
  const { stdout } = await execute("docker", ["network", "inspect", "bridge"]);
  const addresses = networkInterfaces().docker0?.map(({ address }) => address) ?? [];
  return verifiedControlRelayGateway(JSON.parse(stdout), addresses);
}

/** Charge body reads, socket admission and TLS to the original relative budget. */
export function relayBudgetHeaders(
  raw: unknown,
  clock: Clock,
): () => Readonly<Record<string, string>> {
  const receivedAt = clock.now();
  const remaining = parseControlTaskBudget(raw);
  if (remaining === undefined) {
    return () => ({});
  }
  const deadline = receivedAt + remaining;
  return () => ({ [controlTaskBudgetHeader]: encodeControlTaskBudget(deadline, clock.now()) });
}

async function body(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const raw of request) {
    const chunk: unknown = raw;
    if (!Buffer.isBuffer(chunk) || bytes + chunk.byteLength > 16384) {
      throw new Error("CONTROL_FAULT_RELAY_BODY_LIMIT");
    }
    chunks.push(chunk);
    bytes += chunk.byteLength;
  }
  return parseBoundedJson(
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, bytes)),
    { maxDepth: 8, maxKeys: 256, maxArrayItems: 64 },
  );
}

/** Private qualification transport; no route or fault control is added to a production runtime. */
export async function controlFaultRelay(options: {
  readonly origin: string;
  readonly ca: string;
  readonly tls: { readonly cert: string; readonly key: string };
}) {
  assert.match(options.origin, /^https:\/\/127\.0\.0\.1:[0-9]+$/u);
  const gateway = await componentGateway();
  const agent = new Agent({ keepAlive: true, maxSockets: 2, maxTotalSockets: 2 });
  const handlers = new Set<Promise<void>>();
  const drops = new Set<CommandKind>();
  const forwarded = { boot: 0, begin: 0, begin_registered: 0, acquired: 0, settle: 0, lookup: 0 };
  const lost = { boot: 0, begin: 0, begin_registered: 0, acquired: 0, settle: 0 };
  let partitioned = false;
  let refused = 0;
  let closing = false;
  const server = createServer(
    { ...options.tls, minVersion: "TLSv1.2", maxHeaderSize: 8192 },
    (request, response) => {
      if (closing || handlers.size >= 32 || partitioned) {
        refused++;
        request.destroy();
        response.destroy();
        return;
      }
      const timeout = setTimeout(() => {
        request.destroy();
        response.destroy();
      }, 1000);
      const handler = (async () => {
        if (
          request.method !== "POST" ||
          !["/v1/control", "/v1/lookup"].includes(request.url ?? "") ||
          !/^Bearer [a-f0-9]{64}$/u.test(request.headers.authorization ?? "")
        ) {
          throw new Error("CONTROL_FAULT_RELAY_REQUEST_REJECTED");
        }
        const headersAtDispatch = relayBudgetHeaders(
          request.headers[controlTaskBudgetHeader],
          systemClock,
        );
        const input = await body(request);
        const command = request.url === "/v1/control" ? controlCommandSchema.parse(input) : null;
        const kind = command?.kind ?? "lookup";
        const drop = command !== null && drops.delete(command.kind);
        const commandId = request.headers["x-pqe-command-id"];
        assert.equal(typeof commandId, "string");
        if (typeof commandId !== "string") {
          throw new Error("CONTROL_FAULT_RELAY_COMMAND_ID_REQUIRED");
        }
        forwarded[kind]++;
        const value = await boundedHttps({
          url: new URL(request.url ?? "", options.origin),
          ca: options.ca,
          servername: "localhost",
          token: (request.headers.authorization ?? "").slice(7),
          method: "POST",
          input,
          maxBytes: 16384,
          signal: new AbortController().signal,
          deadline: systemClock.now() + 450,
          clock: systemClock,
          agent,
          headers: { "x-pqe-command-id": commandId },
          headersAtDispatch,
        });
        if (drop && command) {
          assert.equal(
            typeof value === "object" && value !== null && Reflect.get(value, "ok") === true,
            true,
            "Only a positively committed upstream response is intentionally lost",
          );
          lost[command.kind]++;
          response.destroy();
          return;
        }
        response.writeHead(200, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        response.end(JSON.stringify(value));
      })();
      handlers.add(handler);
      void handler.then(
        () => {
          clearTimeout(timeout);
          handlers.delete(handler);
        },
        () => {
          clearTimeout(timeout);
          handlers.delete(handler);
          request.destroy();
          response.destroy();
        },
      );
    },
  );
  server.maxConnections = 64;
  server.headersTimeout = 1000;
  server.requestTimeout = 1000;
  server.keepAliveTimeout = 1000;
  server.on("clientError", (_error, socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, gateway ?? "0.0.0.0", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    port: address.port,
    gateway,
    dropNext(kind: CommandKind) {
      assert.equal(drops.has(kind), false, "Each injected loss must be consumed before rearming");
      drops.add(kind);
    },
    partition() {
      partitioned = true;
    },
    heal() {
      partitioned = false;
    },
    snapshot() {
      return Object.freeze({
        forwarded: Object.freeze({ ...forwarded }),
        lost: Object.freeze({ ...lost }),
        refused,
        armed: Object.freeze([...drops]),
        partitioned,
      });
    },
    async close() {
      closing = true;
      const closed = new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        }),
      );
      server.closeIdleConnections();
      await Promise.allSettled([...handlers]);
      agent.destroy();
      server.closeAllConnections();
      await closed;
    },
  };
}
