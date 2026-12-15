import "@angular/compiler";
import {
  bootstrapApplication,
  provideClientHydration,
  withNoHttpTransferCache,
} from "@angular/platform-browser";
import { providePqeClient } from "@pqe-pro/angular";
import { createConsumerClient } from "../fixture.mjs";
import { initialSnapshotToken, observed, Panel } from "./panel.mjs";

const serverPanel = globalThis.document.querySelector("pqe-test-app > main");
if (!serverPanel) {
  throw new Error("MISSING_SERVER_PANEL");
}
const snapshot = JSON.parse(
  globalThis.document.getElementById("pqe-hydration")?.textContent ?? "null",
);
const app = await bootstrapApplication(Panel, {
  providers: [
    provideClientHydration(withNoHttpTransferCache()),
    providePqeClient(createConsumerClient(observed, "angular-browser")),
    { provide: initialSnapshotToken, useValue: snapshot },
  ],
});
await app.whenStable();
if (globalThis.document.querySelector("pqe-test-app > main") !== serverPanel) {
  throw new Error("ANGULAR_SSR_PANEL_REPLACED");
}
globalThis.pqeQualification = {
  snapshot: () => ({
    opens: observed.opens,
    closes: observed.closes,
    aborts: observed.aborts,
    state: observed.store.getSnapshot().status,
    diagnostics: observed.store.diagnostics(),
  }),
  hold: () => {
    observed.hold = true;
  },
  sendInitial: () => observed.sendInitial(),
  unmount: () => app.destroy(),
};
