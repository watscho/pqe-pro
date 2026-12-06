import { createSSRApp } from "vue";
import { Panel, observed } from "./component.mjs";

const target = document.getElementById("app");
if (!target) {
  throw new Error("MISSING_APP");
}
const initial = JSON.parse(document.getElementById("pqe-hydration")?.textContent ?? "null");
const serverPanel = target.firstElementChild;
const app = createSSRApp(Panel, { initial });
app.mount(target);
if (target.firstElementChild !== serverPanel) {
  throw new Error("SSR_PANEL_REPLACED");
}
window.pqeQualification = {
  snapshot: () => ({
    opens: observed.opens,
    closes: observed.closes,
    aborts: observed.aborts,
    state: observed.store?.getSnapshot().status,
    diagnostics: observed.store?.diagnostics(),
  }),
  hold: () => {
    observed.hold = true;
  },
  unmount: () => app.unmount(),
};
