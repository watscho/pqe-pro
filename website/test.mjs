/* global window, document */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, webkit } from "playwright";

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  console.log(engine.name());
  try {
    for (const width of [1366, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      const errors = [];
      const docsUrl = pathToFileURL(resolve("artifacts/site/docs.html")).href;
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(pathToFileURL(resolve("artifacts/site/index.html")).href);
      const fits = async () =>
        assert.equal(
          await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth),
          true,
          page.url(),
        );
      await fits();
      await page.screenshot({ path: `artifacts/${engine.name()}-home-${width}.png` });
      await page.locator("#replay").click();
      await page.getByText("Get started", { exact: false }).first().click();
      await page.getByRole("heading", { name: "Quick start" }).waitFor();
      await fits();
      await page.screenshot({ path: `artifacts/${engine.name()}-docs-${width}.png` });
      await page.locator("#search").fill("defineQuery");
      await page.getByText("defineQuery · core", { exact: true }).click();
      await page.getByRole("heading", { name: "defineQuery" }).waitFor();
      await fits();
      assert.match(
        await page.locator("pre").first().innerText(),
        /import \{ defineQuery \} from "@pqe-pro\/core"/,
      );
      await page.locator("article .snippet a").filter({ hasText: "QueryOptions" }).first().click();
      await page.getByRole("heading", { name: "QueryOptions", exact: true }).waitFor();
      await page.goto(docsUrl + "#metrics-with-opentelemetry");
      await page.locator(".snippet .tok-comment").first().waitFor();
      const colors = await page
        .locator("pre span")
        .evaluateAll((nodes) => nodes.map((node) => window.getComputedStyle(node).color));
      assert.ok(new Set(colors).size >= 4);
      assert.match(await page.locator("pre").first().textContent(), /metrics.getMeter\("pqe"\)/);
      await page.locator("#theme").click();
      const dark = await page.locator("body").evaluate((el) => el.classList.contains("dark"));
      await page.reload();
      await page.locator("pre").first().waitFor();
      assert.equal(
        await page.locator("body").evaluate((el) => el.classList.contains("dark")),
        dark,
      );
      await fits();
      await page.screenshot({ path: `artifacts/${engine.name()}-syntax-${width}.png` });
      await page.locator("#theme").click();
      await page.goto(docsUrl + "#postgresql-to-react");
      await page.getByRole("heading", { name: "PostgreSQL to React", exact: true }).waitFor();
      await fits();
      // The README on npm links to a section without its guide.
      await page.goto(docsUrl + "#prepare-the-database");
      await page.waitForURL(/#postgresql-to-react~prepare-the-database$/);
      await page.getByRole("heading", { name: "Prepare the database", exact: true }).waitFor();
      await page.goto(docsUrl + "#api/source-postgres/PostgresSourceConfig");
      await page.getByRole("heading", { name: "PostgresSourceConfig", exact: true }).waitFor();
      assert.match(await page.locator("article table").first().innerText(), /Default · 50/);
      await fits();
      await page.locator("#search").fill("QueryStore.run");
      await page.getByText("QueryStore.run · browser", { exact: true }).click();
      await page.getByRole("heading", { name: "run", exact: true }).waitFor();
      await fits();
      if (width === 1366) {
        await page.locator("#outline a").filter({ hasText: "Constructor" }).first().click();
        await page.waitForURL(/~constructor$/);
        await page.waitForFunction(() =>
          [...document.querySelectorAll("article h2")].some(
            (h) =>
              h.textContent === "Constructor" && Math.abs(h.getBoundingClientRect().top - 24) < 3,
          ),
        );
        await page.screenshot({ path: `artifacts/${engine.name()}-constructor.png` });
        const { entries, guides } = JSON.parse(await page.locator("#data").textContent());
        const provider = entries.find((e) => e.name === "provider-http");
        for (const name of [
          "provider-http",
          "coordination",
          "core",
          "node",
          "source-http",
          "source-postgres",
        ]) {
          assert.ok(provider.install.includes("@pqe-pro/" + name + "@"));
        }
        const routes = entries.flatMap((e) => [
          [e.name, "@pqe-pro/" + e.name],
          ...e.items.map((s) => [
            e.name + "/" + s.name,
            s.name,
            s.calls.filter((c) => c.name !== s.name && c.name !== "constructor").length,
          ]),
        ]);
        for (const [path, name, methods] of routes) {
          await page.goto(docsUrl + "#api/" + path);
          await page.getByRole("heading", { name, exact: true }).waitFor({ timeout: 2000 });
          await fits();
          if (!name.startsWith("@")) {
            assert.equal(await page.locator(".method h4 + p").count(), methods, path);
            assert.match(
              await page.locator(".run-example pre").first().textContent(),
              /npm (ci|install)/,
            );
            const headings = await page.locator("article h2").allTextContents();
            assert.ok(
              await page
                .locator("article h2")
                .filter({ hasText: "Examples" })
                .evaluate((h) => h.nextElementSibling.nextElementSibling.matches(".snippet")),
              name + " missing usage example",
            );
            for (const title of ["Signature", "Examples", "Errors", "Caveats", "Related API"]) {
              assert.ok(headings.includes(title), name + " missing " + title);
            }
          }
        }
        const links = await page.locator("#links a").evaluateAll((els) => els.map((el) => el.hash));
        assert.equal(links.length, guides.length + entries.length + 2);
        const valid = new Set([...links, "#api", ...routes.map(([path]) => "#api/" + path)]);
        for (const [i, hash] of links.slice(0, guides.length + 1).entries()) {
          await page.goto(docsUrl + hash);
          await page
            .getByRole("heading", {
              name: i === 0 ? "Quick start" : guides[i - 1].title,
              exact: true,
            })
            .waitFor({ timeout: 2000 });
          await fits();
          if (hash === "#runnable-examples") {
            const blocks = page.locator("article pre");
            assert.equal(await blocks.count(), 5);
            for (const [index, file] of ["stream", "telemetry", "budget"].entries()) {
              const block = blocks.nth(index);
              assert.ok(await block.locator(".tok-keyword").filter({ hasText: "import" }).count());
              assert.equal(
                (await block.textContent()).split("<<'JS'\n")[1].split("\nJS")[0],
                readFileSync("examples/docs/" + file + ".mjs", "utf8").trim(),
              );
            }
          }
          // Lists, tables and subheadings of the README must not reach a reader as Markdown.
          const text = await page.locator("article > p, article > ul").allInnerTexts();
          assert.doesNotMatch(text.join("\n"), /^(?:- |\||#{2,3} )|\*\*/mu, hash);
          const anchors = await page
            .locator('article a[href^="#"]')
            .evaluateAll((nodes) => nodes.map((node) => node.hash));
          for (const anchor of anchors) {
            const [guide, section] = anchor.split("~");
            assert.ok(valid.has(guide), hash + " -> " + anchor);
            if (section !== undefined) {
              await page.goto(docsUrl + anchor);
              await page.locator(`#outline a[href="${anchor}"]`).waitFor({ state: "attached" });
            }
          }
        }
        console.log(routes.length, "API pages,", guides.length + 1, "guides");
      }
      assert.deepEqual(errors, []);
      console.log(width, "px passed");
      await page.close();
    }
  } finally {
    await browser.close();
  }
}
