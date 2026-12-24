import { createRequire } from "node:module";

function isNextServer(value: unknown): value is { connection(): Promise<void> } {
  return (
    typeof value === "object" &&
    value !== null &&
    "connection" in value &&
    typeof value.connection === "function"
  );
}

/** Settles in a real request. While Next.js builds a page, it makes the page dynamic instead. */
export async function connection(): Promise<void> {
  // Load the host peer at the request boundary. Its full build toolchain types
  // are outside the SDK's NodeNext and ES2023 declaration contract.
  const require = createRequire(import.meta.url);
  const host: unknown = require("next/server.js");
  if (!isNextServer(host)) {
    throw new Error("NEXT_CONNECTION_REQUIRED");
  }
  await host.connection();
}
