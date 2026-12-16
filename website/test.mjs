import assert from "node:assert/strict";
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
      if (width === 1366) {
        const { entries, guides } = JSON.parse(await page.locator("#data").textContent());
        const routes = entries.flatMap((e) => [
          [e.name, "@pqe-pro/" + e.name],
          ...e.items.map((s) => [e.name + "/" + s.name, s.name]),
        ]);
        for (const [path, name] of routes) {
          await page.goto(docsUrl + "#api/" + path);
          await page.getByRole("heading", { name, exact: true }).waitFor({ timeout: 2000 });
          await fits();
        }
        const links = await page.locator("#links a").evaluateAll((els) => els.map((el) => el.hash));
        assert.equal(links.length, guides.length + entries.length + 2);
        for (const [i, hash] of links.slice(0, guides.length + 1).entries()) {
          await page.goto(docsUrl + hash);
          await page
            .getByRole("heading", {
              name: i === 0 ? "Quick start" : guides[i - 1].title,
              exact: true,
            })
            .waitFor({ timeout: 2000 });
          await fits();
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
