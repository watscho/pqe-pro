import assert from "node:assert/strict";
import type { Locator, Page } from "playwright";

// These pages use solid sRGB colours. Reject unsupported paints instead of assuming white.
function luminance(color: string): number {
  const match = /^rgb\((\d+), (\d+), (\d+)\)$/u.exec(color);
  assert.ok(match, "Expected opaque sRGB, received " + color);
  const channel = (index: number) => {
    const value = Number(match[index]) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(2) + 0.0722 * channel(3);
}

interface Sample {
  element: string;
  foreground: string;
  background: string;
  minimum: number;
}

function checkSamples(samples: Sample[]): void {
  assert.ok(samples.length > 0);
  const failures = new Set<string>();
  for (const { element, foreground, background, minimum } of samples) {
    const a = luminance(foreground);
    const b = luminance(background);
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    if (ratio < minimum) {
      failures.add(element + " " + ratio.toFixed(2) + " < " + String(minimum));
    }
  }
  assert.deepEqual([...failures], []);
}

export async function checkContrast(page: Page, focus?: Locator): Promise<void> {
  const targets = focus ?? page.locator("body *");
  const samples = await targets.evaluateAll((nodes, outlines) => {
    const readings: Sample[] = [];
    function surface(node: Element | null): string {
      for (let parent = node; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (style.opacity !== "1" || style.backgroundImage !== "none") {
          throw new Error("Unsupported surface on " + parent.localName + "." + parent.className);
        }
        if (!/^rgba\(\d+, \d+, \d+, 0\)$/u.test(style.backgroundColor)) {
          return style.backgroundColor;
        }
      }
      throw new Error("Missing page background");
    }
    for (const node of nodes) {
      if (!node.getClientRects().length || node.matches(":disabled, option, .sr-only")) {
        continue;
      }
      const style = getComputedStyle(node);
      const element = node.getAttribute("id") ?? node.getAttribute("class") ?? node.localName;
      if (outlines) {
        readings.push({
          element,
          foreground: style.outlineColor,
          background: surface(node.parentElement),
          minimum: 3,
        });
        continue;
      }
      const field = node.matches("input, select");
      const text = Array.from(node.childNodes).some(
        (child) => child.nodeType === Node.TEXT_NODE && child.textContent?.trim(),
      );
      if (field) {
        readings.push({
          element: element + " border",
          foreground: style.borderTopColor,
          background: surface(node.parentElement),
          minimum: 3,
        });
      }
      if (field || text) {
        const ink = node.matches(":placeholder-shown")
          ? getComputedStyle(node, "::placeholder")
          : style;
        const size = parseFloat(ink.fontSize);
        const large = size >= 24 || (size >= 18.66 && Number(ink.fontWeight) >= 700);
        readings.push({
          element,
          foreground: ink.color,
          background: surface(node),
          minimum: large ? 3 : 4.5,
        });
      }
    }
    return readings;
  }, focus !== undefined);
  checkSamples(samples);
}
