// A stand-in for the backend a real application already has: a small HTTPS JSON service. The query
// server reaches it through @pqe-pro/source-http, which owns every request it starts.
import { createServer, type Server } from "node:https";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";

export const catalogRequest = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("items"),
    board: z.string().min(1).max(64),
    size: z.number().int().min(1).max(50),
  }),
  z.strictObject({
    kind: z.literal("activity"),
    board: z.string().min(1).max(64),
    ids: z.array(z.string().min(1).max(64)).min(1).max(50),
  }),
]);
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
    if (request.method !== "POST" || request.url !== "/catalog") {
      reply(404, { error: "not_found" });
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 16384) {
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        body = undefined;
      }
      const parsed = catalogRequest.safeParse(body);
      if (!parsed.success) {
        reply(400, { error: "invalid_request" });
        return;
      }
      const titles = boards[parsed.data.board] ?? [];
      const items = titles.map((title, index) => ({
        id: `${parsed.data.board}-${index + 1}`,
        title,
      }));
      if (parsed.data.kind === "items") {
        reply(200, { items: items.slice(0, parsed.data.size) });
        return;
      }
      const known = new Set(items.map((item) => item.id));
      const counts = Object.fromEntries(
        parsed.data.ids.filter((id) => known.has(id)).map((id) => [id, id.length]),
      );
      const timer = setTimeout(() => reply(200, { counts }), options.activityDelayMs);
      response.once("close", () => clearTimeout(timer));
    });
  });
}
