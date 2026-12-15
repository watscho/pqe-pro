import { runQuery, type RunResult, type Variant } from "./client.ts";
import type { Product } from "../catalog/domain/model.ts";
import type { Batch } from "../protocol/catalog.ts";
import { labStatusSchema } from "../protocol/lab.ts";

interface PanelState {
  generation: number;
  controller: AbortController | null;
  result: RunResult | null;
}
const states: Record<Variant, PanelState> = {
  B: { generation: 0, controller: null, result: null },
  C: { generation: 0, controller: null, result: null },
  D: { generation: 0, controller: null, result: null },
};
const variants: Variant[] = ["B", "C", "D"];
function element(selector: string, root: ParentNode = document): HTMLElement {
  const node = root.querySelector(selector);
  if (!(node instanceof HTMLElement)) {
    throw new Error(`Missing UI element ${selector}`);
  }
  return node;
}
function typedElement<T extends HTMLElement>(selector: string, constructor: new () => T): T {
  const node = element(selector);
  if (!(node instanceof constructor)) {
    throw new Error(`Unexpected UI element type ${selector}`);
  }
  return node;
}
function panel(variant: Variant): HTMLElement {
  return element(`[data-variant="${variant}"]`);
}
function format(ms: number | null): string {
  return ms === null ? "—" : `${Math.round(ms)} ms`;
}
function price(minor: string): string {
  const amount = BigInt(minor);
  return `${amount / 100n}.${String(amount % 100n).padStart(2, "0")} GEL`;
}

function renderRoot(root: HTMLElement, items: readonly Product[]): void {
  const list = element(".products", root);
  const fragment = document.createDocumentFragment();
  for (const [index, product] of items.entries()) {
    const row = document.createElement("li");
    row.className = "product";
    row.dataset.id = product.id;
    const number = document.createElement("span");
    number.className = "product-number";
    number.textContent = String(index + 1).padStart(2, "0");
    const description = document.createElement("div");
    const name = document.createElement("span");
    name.className = "product-name";
    name.textContent = product.name;
    const cost = document.createElement("span");
    cost.className = "product-price";
    cost.textContent = price(product.priceMinor);
    const delivery = document.createElement("span");
    delivery.className = "delivery pending";
    delivery.textContent = "Delivery pending";
    delivery.dataset.state = "pending";
    description.append(name, cost);
    row.append(number, description, delivery);
    fragment.append(row);
  }
  list.replaceChildren(fragment);
  root.dataset.items = String(items.length);
}

function renderDelivery(root: HTMLElement, items: Batch): void {
  for (const item of items) {
    const node = root.querySelector<HTMLElement>(`[data-id="${item.id}"] .delivery`);
    if (!node) {
      continue;
    }
    node.dataset.state = item.result.status;
    node.classList.remove("pending");
    node.textContent =
      item.result.status === "ready"
        ? `${item.result.value.estimatedDays}d · ${price(item.result.value.feeMinor)}`
        : item.result.status === "unavailable"
          ? "Not available"
          : item.result.status === "error"
            ? item.result.code
            : `Skipped: ${item.result.reason}`;
  }
}

async function run(variant: Variant): Promise<RunResult> {
  const state = states[variant];
  state.generation++;
  const generation = state.generation;
  state.controller?.abort();
  const controller = new AbortController();
  state.controller = controller;
  const root = panel(variant);
  const started = performance.now();
  root.dataset.status = "connecting";
  root.dataset.items = "0";
  element(".products", root).replaceChildren();
  element(".empty", root).hidden = false;
  element(".phase", root).textContent = "Connecting";
  element(".first-time", root).textContent = "—";
  element(".full-time", root).textContent = "—";
  element(".event-log", root).textContent = "Awaiting response";
  void status();
  const current = () => state.generation === generation;
  const result = await runQuery(variant, controller.signal, {
    root(items) {
      if (!current()) {
        return;
      }
      renderRoot(root, items);
      root.dataset.status = "streaming";
      element(".empty", root).hidden = true;
      element(".first-time", root).textContent = format(performance.now() - started);
    },
    delivery(items) {
      if (current()) {
        renderDelivery(root, items);
      }
    },
    phase(value) {
      if (current()) {
        element(".phase", root).textContent = value;
      }
    },
    interrupted(ids, code) {
      if (!current()) {
        return;
      }
      for (const id of ids) {
        const node = root.querySelector<HTMLElement>(`[data-id="${id}"] .delivery`);
        if (node) {
          node.textContent = code;
          node.dataset.state = "client_error";
          node.classList.remove("pending");
        }
      }
    },
  });
  if (current()) {
    state.result = result;
    state.controller = null;
    root.dataset.status = result.status;
    element(".first-time", root).textContent = format(result.firstCardsCommitMs);
    element(".full-time", root).textContent = format(result.completeParsedMs);
    element(".event-log", root).textContent =
      result.error ??
      result.events.map((event) => `${event.type} ${Math.round(event.atMs)} ms`).join(" → ");
    const first = element(".timeline-root", root);
    const last = element(".timeline-all", root);
    first.style.width = `${Math.min(100, (result.firstCardsCommitMs ?? 0) / 15)}%`;
    last.style.width = `${Math.min(100, (result.completeParsedMs ?? result.totalMs) / 15)}%`;
    await status();
  }
  return result;
}

async function status(): Promise<void> {
  try {
    const response = await fetch("/__lab/status");
    const value = labStatusSchema.parse(await response.json());
    typedElement("#profile", HTMLSelectElement).value = value.simulator.profile;
    element("#route-status").textContent =
      `Browser → Nginx → Node → ${value.catalog.kind === "postgres" ? "PostgreSQL + " : ""}HTTP simulator`;
    element("#catalog-source").textContent =
      `${value.catalog.kind === "postgres" ? `PostgreSQL ${value.catalog.serverVersion}` : "Fixture catalog"} · Trusted lab identity · HTTP/1.1 through local Nginx`;
    element("#resource-status").textContent = JSON.stringify(value, null, 2);
  } catch {
    element("#resource-status").textContent = "Resource status unavailable";
  }
}

for (const variant of variants) {
  element(".run-one", panel(variant)).addEventListener("click", () => {
    void run(variant);
  });
}
element("#compare").addEventListener("click", () => {
  void Promise.all(variants.map(run));
});
element("#stop").addEventListener("click", () => {
  for (const variant of variants) {
    states[variant].controller?.abort();
  }
});
element("#release").addEventListener("click", () => {
  void fetch("/__lab/release", { method: "POST" });
});
const profileSelect = typedElement("#profile", HTMLSelectElement);
profileSelect.addEventListener("change", () => {
  const select = profileSelect;
  typedElement("#compare", HTMLButtonElement).disabled = true;
  void fetch("/__lab/scenario", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ profile: select.value }),
  })
    .then((response) => {
      if (!response.ok) {
        throw new Error("Profile update failed");
      }
      element("#profile-status").textContent =
        `${select.selectedOptions[0]?.textContent ?? select.value} selected`;
    })
    .catch(() => {
      element("#profile-status").textContent = "Profile update failed";
    })
    .finally(() => {
      typedElement("#compare", HTMLButtonElement).disabled = false;
    });
});
// A constrained product list or long counter line needs a keyboard scroll target.
// Keep empty and unconstrained content out of the tab order.
const scrollTargets = new ResizeObserver((entries) => {
  for (const { target } of entries) {
    if (target.scrollHeight > target.clientHeight || target.scrollWidth > target.clientWidth) {
      target.setAttribute("tabindex", "0");
    } else {
      target.removeAttribute("tabindex");
    }
  }
});
window.addEventListener("pageshow", () => {
  for (const target of document.querySelectorAll(".products, #resource-status")) {
    scrollTargets.observe(target);
  }
});
window.addEventListener("pagehide", () => {
  scrollTargets.disconnect();
  for (const variant of variants) {
    states[variant].controller?.abort();
  }
});
declare global {
  interface Window {
    pqeLab: { run(variant: Variant): Promise<RunResult>; results(): readonly (RunResult | null)[] };
  }
}
window.pqeLab = { run, results: () => variants.map((variant) => states[variant].result) };
element("#route-status").textContent = "Checking catalog source";
void status();
