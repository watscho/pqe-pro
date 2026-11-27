import { StrictMode } from "react";
import { hydrateRoot } from "react-dom/client";
import { NativePanel, nativeObserved } from "./native-panel.tsx";

declare global {
  interface Window {
    nativeHydration: {
      snapshot(): {
        status: string | undefined;
        opens: number;
        diagnostics:
          ReturnType<NonNullable<typeof nativeObserved.store>["diagnostics"]> | undefined;
      };
      unmount(): void;
    };
  }
}

const target = document.getElementById("app");
const data = document.getElementById("pqe-hydration");
if (!(target instanceof HTMLElement) || !data) {
  throw new Error("MISSING_NATIVE_SSR_BOOTSTRAP");
}
const snapshot: unknown = JSON.parse(data.textContent ?? "null");
const root = hydrateRoot(
  target,
  <StrictMode>
    <NativePanel initial={snapshot} />
  </StrictMode>,
);
window.nativeHydration = {
  snapshot: () => ({
    status: nativeObserved.store?.getSnapshot().status,
    opens: nativeObserved.opens,
    diagnostics: nativeObserved.store?.diagnostics(),
  }),
  unmount: () => root.unmount(),
};
