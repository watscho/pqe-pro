import { useLayoutEffect, useRef, useState } from "react";
import { createQueryStore, type BrowserTransport } from "../../browser/store.ts";
import { fetchTransport } from "../../browser/fetch-transport.ts";
import { twoRequestTransport } from "../../browser/comparison-transport.ts";
import { useOwnedQuery } from "../../react/hooks.ts";
import type { Entity } from "../../execution/domain/query-model.ts";
import type { PublicContract, Schemas } from "../../execution/application/generic-contracts.ts";
import { ResultsTable } from "./results-table.tsx";
import { QueryTimeline, type ComparisonVariant, type QueryTiming } from "./query-timeline.tsx";

interface QueryPanelProps<I, B extends Entity, S extends Schemas> {
  readonly contract: PublicContract<I, B, S>;
  readonly input: I;
  readonly variant: ComparisonVariant;
  readonly authorization: string;
  readonly enabled: boolean;
}

function comparisonTransport<I, B extends Entity, S extends Schemas>(
  contract: PublicContract<I, B, S>,
  variant: ComparisonVariant,
  authorization: string,
): BrowserTransport<I> {
  const headers = () => (authorization ? { authorization } : {});

  if (variant === "D") {
    return twoRequestTransport(contract, {
      rootEndpoint: "/v1/query/json",
      enrichmentEndpoint: "/v1/enrichment",
      headers,
    });
  }

  return fetchTransport(contract, {
    endpoint: variant === "B" ? "/v1/query/json" : "/v1/query/ndjson",
    format: variant === "B" ? "json" : "ndjson",
    headers,
  });
}

export function QueryPanel<I, B extends Entity, S extends Schemas>({
  contract,
  input,
  variant,
  authorization,
  enabled,
}: QueryPanelProps<I, B, S>) {
  const groups = Object.keys(contract.groups).filter((group): group is Extract<keyof S, string> =>
    Object.hasOwn(contract.groups, group),
  );
  const [timing, setTiming] = useState<QueryTiming>({ first: null, full: null });
  const startedAt = useRef(0);
  const runButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const measured = useRef({ generation: 0, first: false, full: false });
  const { store, snapshot } = useOwnedQuery(() =>
    createQueryStore({
      contract,
      groups,
      transport: comparisonTransport(contract, variant, authorization),
      clientBudgetMs: 2500,
    }),
  );

  // DOM commit timestamps are measurements; they cannot be derived during rendering.
  useLayoutEffect(() => {
    const state = measured.current;

    if (state.generation !== snapshot.generation || !startedAt.current) {
      return;
    }

    if (snapshot.execution.initial && !state.first) {
      state.first = true;
      setTiming((value) => ({ ...value, first: performance.now() - startedAt.current }));
    }

    if (snapshot.status === "complete" && !state.full) {
      state.full = true;
      setTiming((value) => ({ ...value, full: performance.now() - startedAt.current }));
    }
  }, [snapshot]);

  // Disabling a focused button drops focus to the document. Move it before that happens,
  // including when a response finishes while the user is deciding whether to cancel.
  useLayoutEffect(() => {
    const cancel = cancelButton.current;
    if (cancel) {
      const disabled = snapshot.status !== "running";
      if (disabled && document.activeElement === cancel) {
        runButton.current?.focus();
      }
      cancel.disabled = disabled;
    }
  }, [snapshot.status]);

  function handleRun(): void {
    startedAt.current = performance.now();
    setTiming({ first: null, full: null });

    try {
      const execution = store.run(input);
      measured.current = { generation: execution.generation, first: false, full: false };
      void execution.settled;
    } catch {
      startedAt.current = 0;
    }
  }

  return (
    <section className="query-panel">
      <div className="actions">
        <button
          id="run"
          ref={runButton}
          type="button"
          onClick={handleRun}
          disabled={!enabled}
        >
          Run query
        </button>
        <button
          id="cancel"
          ref={cancelButton}
          type="button"
          className="secondary"
          onClick={store.cancel}
        >
          Cancel
        </button>
        <span
          role="status"
          aria-live="polite"
          id="status"
        >
          {snapshot.status}
        </span>
      </div>
      <QueryTimeline
        timing={timing}
        variant={variant}
      />
      {snapshot.error ? (
        <p
          className="error"
          role="alert"
        >
          {snapshot.error}
        </p>
      ) : null}
      <ResultsTable
        snapshot={snapshot.execution}
        groups={groups}
      />
      <p className="note">
        Timing measures DOM commits, separately from paint and image readiness. Refresh starts a new
        generation. No stream replay or automatic SSR continuation.
      </p>
    </section>
  );
}
