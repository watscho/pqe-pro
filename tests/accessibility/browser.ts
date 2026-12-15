import assert from "node:assert/strict";
import { once } from "node:events";
import type { Server } from "node:http";
import { resolve } from "node:path";
import { build } from "esbuild";
import type { Locator, Page } from "playwright";
import { checkContrast } from "./contrast.ts";

process.env.PLAYWRIGHT_BROWSERS_PATH = resolve(".cache/playwright");
const { chromium, webkit } = await import("playwright");
export const browsers = [chromium, webkit];

export async function bundle(entry: string): Promise<string> {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2022",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"development"' },
  });
  const script = result.outputFiles[0]?.text;
  assert.ok(script);
  return script;
}

export async function listen(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

export async function checkFocus(target: Locator): Promise<void> {
  const focus = await target.evaluate((node) => {
    const style = getComputedStyle(node);
    return {
      active: document.activeElement === node,
      visible:
        node.matches(":focus-visible") &&
        style.outlineStyle !== "none" &&
        parseFloat(style.outlineWidth) > 0,
    };
  });
  assert.deepEqual(focus, { active: true, visible: true }, target.toString());
  await checkContrast(target.page(), target);
}

export async function tabTo(target: Locator, reverse = false): Promise<void> {
  const page = target.page();
  await target.waitFor({ state: "visible", timeout: 5000 });
  // On macOS, WebKit uses Option+Tab for links and buttons in addition to form fields.
  const fullKeyboard =
    process.platform === "darwin" && page.context().browser()?.browserType().name() === "webkit";
  await page.keyboard.press((reverse ? "Shift+" : "") + (fullKeyboard ? "Alt+Tab" : "Tab"));
  await checkFocus(target);
}

export async function checkKeyboardScroll(
  page: Page,
  arrow: "ArrowRight" | "ArrowDown",
): Promise<void> {
  // Hold the arrow through WebKit's focus scroll. A synthetic keydown/keyup in the
  // same frame can stop that animation before the nested scroller moves at all.
  await page.keyboard.press(arrow, { delay: 200 });
  await page.waitForFunction(
    (key) => (document.activeElement?.[key === "ArrowRight" ? "scrollLeft" : "scrollTop"] ?? 0) > 0,
    arrow,
  );
}

export async function checkLayout(page: Page): Promise<void> {
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    true,
    "Page fits the viewport",
  );
  const clipped = await page
    .locator("button, select, input, .actions, #status")
    .evaluateAll((nodes) =>
      nodes
        .filter((node) => {
          const rect = node.getBoundingClientRect();
          if (node instanceof HTMLSelectElement) {
            // WebKit counts part of the native select border in scrollWidth. Measure
            // the actual option labels against the available content width as well.
            const style = getComputedStyle(node);
            const context = document.createElement("canvas").getContext("2d");
            if (!context) {
              throw new Error("Cannot measure option labels");
            }
            context.font = style.font;
            const width =
              node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
            if (
              Array.from(node.options).some(
                (option) => context.measureText(option.text).width > width,
              ) ||
              node.scrollWidth > node.offsetWidth
            ) {
              return true;
            }
          } else if (node.scrollWidth > node.clientWidth) {
            return true;
          }
          return rect.left < 0 || rect.right > innerWidth;
        })
        .map((node) => node.getAttribute("id") ?? node.getAttribute("class")),
    );
  assert.deepEqual(clipped, [], "Controls and query status fit");
}
