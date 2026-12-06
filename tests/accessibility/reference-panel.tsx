import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { z } from "zod";
import { defineContract } from "../../src/protocol/contract.ts";
import { QueryPanel } from "../../src/reference/presentation/query-panel.tsx";

// The reference query panel with a small contract; the test server answers its fixed endpoints.
const contract = defineContract({
  id: "notes.list.v1",
  input: z.strictObject({ size: z.number().int().positive() }),
  base: z.strictObject({ id: z.string(), text: z.string() }),
  groups: { owner: z.strictObject({ name: z.string() }) },
});

const target = document.getElementById("app");

if (!(target instanceof HTMLElement)) {
  throw new Error("MISSING_APP");
}

createRoot(target).render(
  <StrictMode>
    <QueryPanel
      contract={contract}
      input={{ size: 1 }}
      variant="C"
      authorization="Bearer accessibility-test"
      enabled
    />
  </StrictMode>,
);
