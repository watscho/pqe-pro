// Starts the catalog service and the query server in one process.
//
//   TLS_CERT_FILE=cert.pem TLS_KEY_FILE=key.pem node dist/server.js
//
// The certificate must cover 127.0.0.1. PORT (default 8443) and CATALOG_PORT (default 9443) pick
// the ports; 0 lets the system choose. The server prints one `ready` line with its URL.
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { QueryServer } from "@pqe-pro/node";
import { createCatalogService } from "./catalog-service.ts";
import { createBoardEngine } from "./engine.ts";

const required = (name: string) => {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
};
const cert = readFileSync(required("TLS_CERT_FILE"), "utf8");
const key = readFileSync(required("TLS_KEY_FILE"), "utf8");
const host = "127.0.0.1";
const token = randomBytes(32).toString("base64url");

const catalogService = createCatalogService({ cert, key, token, activityDelayMs: 150 });
await new Promise<void>((resolve) =>
  catalogService.listen(Number(process.env.CATALOG_PORT ?? 9443), host, resolve),
);
const catalogPort = (catalogService.address() as AddressInfo).port;

const { engine, catalog } = createBoardEngine({
  catalogEndpoint: `https://${host}:${catalogPort}/catalog`,
  // The example certificate is self-signed, so it is its own certificate authority.
  catalogCa: cert,
  catalogToken: token,
});
await catalog.verify();

const server = new QueryServer(engine, { tls: { cert, key }, drainMs: 2000, hardCutoffMs: 5000 });
await server.listen(host, Number(process.env.PORT ?? 8443));
const port = (server.server.address() as AddressInfo).port;
console.log(`ready https://${host}:${port}`);

let stopping = false;
const stop = async () => {
  if (stopping) {
    return;
  }
  stopping = true;
  // Draining waits for running queries; the source closes only after it owns no request.
  await server.close();
  catalog.close();
  await new Promise<void>((resolve) => catalogService.close(() => resolve()));
  console.log("stopped");
};
process.once("SIGTERM", () => void stop());
process.once("SIGINT", () => void stop());
