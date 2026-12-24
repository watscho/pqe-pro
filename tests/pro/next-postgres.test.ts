// The PostgreSQL source inside a real Next.js application, against the real TLS server. Turbopack
// cannot load its driver from a bundle, so this is what `serverPackages` has to prevent.
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "pg";
import { z } from "zod";
import { createApp } from "../consumers/next/host.mjs";
import { sourceConfig } from "./config.ts";
import { connectionConfig, guardProfile, qualificationSet } from "./profiles.mjs";

const id = "00000000-0000-4000-8000-000000000500";
const imageOf = (tenant: number) => `https://images.pqe.example/${tenant}/500.webp`;
const eventSchema = z.looseObject({ type: z.string(), group: z.string().optional() });

/** The generation of the instance that owns it, for each open connection of the application. */
async function connections(owner: Client): Promise<string[]> {
  const { rows } = await owner.query<{ application_name: string }>(
    `SELECT application_name FROM pg_stat_activity
     WHERE usename = 'pqe_pro_reader' AND application_name LIKE 'pqe.%'`,
  );
  // The name also says whether the connection reads data or observes the others.
  return rows.map(({ application_name: name }) => {
    const generation = /^pqe\.(?:pro|probe)\.([0-9a-f-]{36})$/u.exec(name)?.[1];
    assert.ok(generation, `unexpected connection ${name}`);
    return generation;
  });
}

for (const [profile, bundler] of [
  ["pg17", "webpack"],
  ["pg18", "turbopack"],
] as const) {
  void test(`${profile}: a route and a page built with ${bundler} read through one instance`, async () => {
    assert.equal(qualificationSet, "component");
    await guardProfile(profile);
    const { serverId, host, port, servername, database, user, password, ca, expectedMajor } =
      await sourceConfig(profile);
    const settings = { serverId, host, port, servername, database, user, password, ca };
    const owner = new Client(await connectionConfig(profile, "pqe_pro_owner"));
    const app = await createApp("tests/consumers/next/postgres");
    let server: Awaited<ReturnType<typeof app.start>> | undefined;
    try {
      await owner.connect();
      await app.build(bundler);
      server = await app.start({
        TEST_DATABASE: JSON.stringify({
          ...settings,
          id: "catalog",
          expectedMajor,
          rlsRelations: ["catalog.products"],
        }),
      });
      const { origin } = server;
      const ask = (tenant: number, defer: readonly string[]) =>
        fetch(`${origin}/api/pqe/v1/query/ndjson`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie: `tenant=tenant-${tenant}` },
          body: JSON.stringify({ protocolVersion: 1, query: "product.v1", input: { id }, defer }),
        });

      await Promise.all(
        [1, 2, 3, 4].map(async (tenant) => {
          const cookie = `tenant=tenant-${tenant}`;
          const [route, page] = await Promise.all([
            ask(tenant, ["price"]),
            fetch(`${origin}/?id=${id}`, { headers: { cookie } }),
          ]);
          assert.deepEqual([route.status, page.status], [200, 200]);
          for (const text of [await route.text(), await page.text()]) {
            const images = new Set(text.match(/https:\/\/images\.pqe\.example\/\d\/500\.webp/gu));
            assert.deepEqual([...images], [imageOf(tenant)]);
          }
        }),
      );

      // An error of the source is recognized, so the source and the engine share one core.
      const broken = (await (await ask(1, ["price", "broken"])).text())
        .trimEnd()
        .split("\n")
        .map((line) => eventSchema.parse(JSON.parse(line)))
        .find((event) => event.group === "broken");
      assert.match(JSON.stringify(broken), /"code":"UPSTREAM_ERROR"/u);
      assert.match(
        server.output(),
        /\[test\] broken: .*SQLSTATE 42703: column "prise" does not exist/u,
      );

      const open = await connections(owner);
      assert.ok(open.length > 0);
      assert.equal(new Set(open).size, 1, "the route and the page have an instance each");
      assert.equal(await server.stop(), 143);
      // Next.js does not wait for `close()`, so the server may learn only from the closed sockets.
      const deadline = performance.now() + 5000;
      while ((await connections(owner)).length) {
        assert.ok(performance.now() < deadline, "a connection outlived the application");
        await sleep(20);
      }
    } finally {
      await server?.stop();
      await app.remove();
      await owner.end();
    }
  });
}
