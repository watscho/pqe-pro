import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ReferenceApp } from "./presentation/reference-app.tsx";

const target = document.getElementById("app");

if (!(target instanceof HTMLElement)) {
  throw new Error("MISSING_APP");
}

createRoot(target).render(
  <StrictMode>
    <ReferenceApp />
  </StrictMode>,
);
