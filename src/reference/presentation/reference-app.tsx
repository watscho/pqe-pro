import { useState } from "react";
import { catalogContract } from "../../catalog/application/public-contract.ts";
import { workItemsContract } from "../../work-items/application/public-contract.ts";
import { QueryPanel } from "./query-panel.tsx";
import type { ComparisonVariant } from "./query-timeline.tsx";

type ReferenceDomain = "catalog" | "work";

function parseVariant(value: string): ComparisonVariant {
  if (value === "B" || value === "C" || value === "D") {
    return value;
  }

  throw new Error("INVALID_VARIANT");
}

function parseDomain(value: string): ReferenceDomain {
  if (value === "catalog" || value === "work") {
    return value;
  }

  throw new Error("INVALID_DOMAIN");
}

export function ReferenceApp() {
  const [variant, setVariant] = useState<ComparisonVariant>("C");
  const [domain, setDomain] = useState<ReferenceDomain>("catalog");
  const [authorization, setAuthorization] = useState("");
  const [contextId, setContextId] = useState("");
  const [identityGeneration, setIdentityGeneration] = useState(0);
  const panelKey = `${domain}:${variant}:${contextId}:${identityGeneration}`;
  const enabled = authorization.length > 0 && contextId.length > 0;

  function handleIdentityChange(value: string): void {
    setAuthorization(value);
    setIdentityGeneration((generation) => generation + 1);
  }

  return (
    <main className="workspace">
      <header>
        <p className="eyebrow">PQE PRO · REFERENCE WORKSPACE</p>
        <h1>See the required root first.</h1>
        <p>
          Compare one JSON response, progressive NDJSON, and an independently authorized second
          request.
        </p>
      </header>
      <section
        className="controls"
        aria-label="Query controls"
      >
        <label htmlFor="domain">
          Domain
          <select
            id="domain"
            value={domain}
            onChange={(event) => setDomain(parseDomain(event.currentTarget.value))}
          >
            <option value="catalog">Catalog · two groups</option>
            <option value="work">Work Items · four groups</option>
          </select>
        </label>
        <label htmlFor="variant">
          Delivery
          <select
            id="variant"
            value={variant}
            onChange={(event) => setVariant(parseVariant(event.currentTarget.value))}
          >
            <option value="B">B · final JSON</option>
            <option value="C">C · progressive NDJSON</option>
            <option value="D">D · root + enrichment</option>
          </select>
        </label>
        <label
          className="identity"
          htmlFor="authorization"
        >
          Host-issued bearer token
          <input
            id="authorization"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={authorization}
            maxLength={8192}
            onChange={(event) => handleIdentityChange(event.currentTarget.value)}
            placeholder="Bearer …"
          />
        </label>
        <label htmlFor="context-id">
          {domain === "catalog" ? "Authorized delivery context" : "Authorized board"}
          <input
            id="context-id"
            value={contextId}
            maxLength={64}
            onChange={(event) => setContextId(event.currentTarget.value)}
            autoComplete="off"
          />
        </label>
      </section>
      {domain === "catalog" ? (
        <QueryPanel
          key={panelKey}
          contract={catalogContract}
          input={{
            categoryId: "chairs",
            sort: "newest",
            pageSize: 18,
            deliveryContextId: contextId,
          }}
          variant={variant}
          authorization={authorization}
          enabled={enabled}
        />
      ) : (
        <QueryPanel
          key={panelKey}
          contract={workItemsContract}
          input={{ boardId: contextId, pageSize: 18 }}
          variant={variant}
          authorization={authorization}
          enabled={enabled}
        />
      )}
      <footer>
        Local reference matrix. Authentication belongs to the host; tenant headers are not
        authorization.
      </footer>
    </main>
  );
}
