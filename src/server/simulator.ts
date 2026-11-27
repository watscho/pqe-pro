import { createServer, type Server } from "node:http";
import { z } from "zod";
import { entityIdSchema } from "../catalog/domain/model.ts";
import { readJson } from "./body.ts";
import type { Scenario } from "../protocol/lab.ts";
import { fixtureProducts } from "../catalog/infrastructure/fixture-catalog.ts";

const allowedIds = new Set(fixtureProducts.map((product) => product.id));
const batchInput = z
  .strictObject({
    ids: z.array(entityIdSchema).min(1).max(50),
    destinationToken: z.enum(["fixture-destination-private", "fixture-destination-b-private"]),
  })
  .refine((value) => value.ids.every((id) => allowedIds.has(id)));

export interface Simulator {
  readonly server: Server;
  scenario(value: Scenario): void;
  release(): void;
  snapshot(): { profile: Scenario; active: number; calls: number; peakActive: number };
}

export function createSimulator(options: { onStart?: () => void } = {}): Simulator {
  let profile: Scenario = "slow";
  let active = 0;
  let calls = 0;
  let peakActive = 0;
  const pending = new Set<() => void>();
  const server = createServer((request, response) => {
    void (async () => {
      if (request.method !== "POST" || request.url !== "/batch") {
        response.writeHead(404).end();
        return;
      }
      const parsed = batchInput.safeParse(await readJson(request, new AbortController().signal));
      if (!parsed.success) {
        response.writeHead(400).end();
        return;
      }
      const current = profile;
      active++;
      calls++;
      peakActive = Math.max(peakActive, active);
      options.onStart?.();
      try {
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              pending.delete(finish);
              resolve();
            }
          };
          const timer = setTimeout(
            finish,
            current === "blocked"
              ? 1800
              : current === "timeout"
                ? 1200
                : current === "fast"
                  ? 5
                  : 600,
          );
          if (current === "blocked") {
            pending.add(finish);
          }
        });
        const items = parsed.data.ids.map((id) => {
          const ordinal = Number.parseInt(id.slice(-12), 10) - 1;
          return {
            id,
            result: {
              status: "ready",
              value: {
                estimatedDays: 1 + (ordinal % 3),
                feeMinor: String(
                  500 +
                    (ordinal % 4) * 100 +
                    (parsed.data.destinationToken === "fixture-destination-b-private" ? 200 : 0),
                ),
                currency: "GEL",
              },
            },
          };
        });
        if (current === "invalid") {
          items.pop();
        }
        if (!response.destroyed) {
          response
            .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
            .end(JSON.stringify(items));
        }
      } finally {
        active--;
      }
    })().catch(() => {
      if (!response.headersSent && !response.destroyed) {
        response.writeHead(400).end();
      }
    });
  });
  return {
    server,
    scenario(value) {
      profile = value;
    },
    release() {
      for (const finish of [...pending]) {
        finish();
      }
    },
    snapshot: () => ({ profile, active, calls, peakActive }),
  };
}
