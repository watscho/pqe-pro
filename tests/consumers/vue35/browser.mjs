import { createSSRApp, h } from "vue";
import { PqeProvider } from "@pqe-pro/vue";
import { createConsumerClient } from "./fixture.mjs";
import { Panel, observed } from "./component.mjs";

const target = document.getElementById("app");
if (!target) {
  throw new Error("MISSING_APP");
}
const initial = JSON.parse(document.getElementById("pqe-hydration")?.textContent ?? "null");
const serverPanel = target.firstElementChild;
const outer = createConsumerClient(observed, "outer");
const client = createConsumerClient(observed, "browser");
const app = createSSRApp({
  render: () =>
    h(
      PqeProvider,
      { client: outer },
      {
        default: () => h(PqeProvider, { client }, { default: () => h(Panel, { initial }) }),
      },
    ),
});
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
  sendInitial: () => observed.sendInitial(),
  unmount: () => app.unmount(),
};
