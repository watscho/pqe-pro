import { createQueryStore } from "progressive-query-engine/browser";
import { useOwnedQuery } from "progressive-query-engine/react";
import { nativeContract, nativeGroups } from "./native-contract.ts";

function createNativeStore(initial: unknown) {
  return createQueryStore({
    contract: nativeContract,
    groups: nativeGroups,
    initialSnapshot: initial,
    clientBudgetMs: 3000,
    transport: {
      async open() {
        nativeObserved.opens++;
        throw new Error("UNEXPECTED_SSR_CONTINUATION");
      },
    },
  });
}
export const nativeObserved: {
  opens: number;
  store: ReturnType<typeof createNativeStore> | undefined;
} = { opens: 0, store: undefined };

export function NativePanel({ initial }: { readonly initial: unknown }) {
  const { store, snapshot } = useOwnedQuery(() => createNativeStore(initial));
  nativeObserved.store = store;
  return (
    <main>
      <h1>Work Items · native SSR snapshot</h1>
      <p role="status">{snapshot.status}</p>
      <p>Ready cells: {snapshot.execution.completion?.summary.ready ?? 0}</p>
      <table>
        <thead>
          <tr>
            <th scope="col">ID</th>
            <th scope="col">Title</th>
          </tr>
        </thead>
        <tbody>
          {snapshot.execution.initial?.page.items.map((item) => (
            <tr
              key={item.id}
              data-id={item.id}
            >
              <td>{item.id}</td>
              <td>{item.title}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  );
}
