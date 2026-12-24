// A stand-in for the backend a real application already has: a small HTTPS JSON service. The query
// server reaches it through @pqe-pro/source-http, which owns every request it starts.
import { createServer, type Server } from "node:https";
import { timingSafeEqual } from "node:crypto";
import * as z from "zod";

export const itemsResponse = z.strictObject({
  items: z.array(z.strictObject({ id: z.string(), title: z.string() })).max(50),
});
export const activityResponse = z.strictObject({
  counts: z.record(z.string(), z.number().int().nonnegative()),
});

const boards: Readonly<Record<string, readonly string[]>> = {
  main: ["Write the release notes", "Review the pool limits", "Plan the next sprint"],
  public: ["Read the documentation"],
};

export interface CatalogServiceOptions {
  readonly cert: string;
  readonly key: string;
  readonly token: string;
  /** How long the activity answer takes, to show the optional group arriving later. */
  readonly activityDelayMs: number;
}

export function createCatalogService(options: CatalogServiceOptions): Server {
  const expected = Buffer.from(`Bearer ${options.token}`);
  return createServer({ cert: options.cert, key: options.key }, (request, response) => {
    const reply = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const presented = Buffer.from(request.headers.authorization ?? "");
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
      reply(401, { error: "unauthorized" });
      return;
    }
    const { pathname, searchParams } = new URL(request.url ?? "/", "https://catalog.invalid");
    const [, name, resource] = /^\/boards\/([^/]+)\/(items|activity)$/u.exec(pathname) ?? [];
    if (request.method !== "GET" || name === undefined) {
      reply(404, { error: "not_found" });
      return;
    }
    const board = decodeURIComponent(name);
    const items = (boards[board] ?? []).map((title, index) => ({
      id: `${board}-${index + 1}`,
      title,
    }));
    if (resource === "items") {
      reply(200, { items: items.slice(0, Number(searchParams.get("size") ?? 50)) });
      return;
    }
    const known = new Set(items.map((item) => item.id));
    const counts = Object.fromEntries(
      searchParams
        .getAll("id")
        .filter((id) => known.has(id))
        .map((id) => [id, id.length]),
    );
    const timer = setTimeout(() => reply(200, { counts }), options.activityDelayMs);
    response.once("close", () => clearTimeout(timer));
  });
}
