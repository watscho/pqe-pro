// Runs the board query from Node with the browser store and prints what arrived.
//
//   NODE_EXTRA_CA_CERTS=cert.pem node dist/client.js https://127.0.0.1:8443
import { createQueryStore, fetchTransport } from "@pqe-pro/browser";
import { boardContract } from "./contract.ts";

const origin = process.argv[2] ?? "https://127.0.0.1:8443";
const store = createQueryStore({
  contract: boardContract,
  groups: ["activity"],
  clientBudgetMs: 3000,
  transport: fetchTransport(boardContract, {
    endpoint: `${origin}/v1/query/ndjson`,
    format: "ndjson",
  }),
});
// The status sequence a subscriber sees, for example running, then complete.
const statuses: string[] = [];
const unsubscribe = store.subscribe(() => {
  const status = store.getSnapshot().status;
  if (statuses.at(-1) !== status) {
    statuses.push(status);
  }
});
try {
  await store.run({ board: "main", size: 20 }).settled;
  const { status, execution, error } = store.getSnapshot();
  console.log(
    JSON.stringify({
      status,
      statuses,
      error,
      items: execution.initial?.page.items ?? [],
      patches: execution.patches.map((patch) => ({ group: patch.group, items: patch.items })),
      completion: execution.completion,
    }),
  );
} finally {
  unsubscribe();
  store.dispose();
  // The store releases its network reads before the process ends.
  await store.settled();
}
