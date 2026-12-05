// A React client. The same component works in a browser bundle and in server-side rendering.
import { createQueryStore, fetchTransport } from "@pqe-pro/browser";
import { useOwnedQuery } from "@pqe-pro/react";
import { boardContract } from "./contract.ts";

export interface BoardProps {
  /** The query route; a relative path in a browser, for example "/v1/query/ndjson". */
  readonly endpoint: string;
}

export function Board({ endpoint }: BoardProps) {
  const { store, snapshot } = useOwnedQuery(() =>
    createQueryStore({
      contract: boardContract,
      groups: ["activity"],
      clientBudgetMs: 3000,
      transport: fetchTransport(boardContract, { endpoint, format: "ndjson" }),
    }),
  );
  // At most one patch per group; its rows were validated against the contract before publication.
  const patch = snapshot.execution.patches.find((candidate) => candidate.group === "activity");
  const activity = new Map(patch?.items.map((row) => [row.id, row.result]));
  return (
    <section>
      <button onClick={() => store.run({ board: "main", size: 20 })}>Load</button>
      <p role="status">{snapshot.status}</p>
      <ul>
        {snapshot.execution.initial?.page.items.map((item) => {
          const cell = activity.get(item.id);
          return (
            <li key={item.id}>
              {item.title}
              {cell?.status === "ready" ? ` (${(cell.value as { count: number }).count})` : ""}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
