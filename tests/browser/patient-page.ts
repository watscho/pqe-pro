import { createPqeClient } from "../../src/browser/client.ts";
import { customerContract } from "./patient-contract.ts";

type Group = "orders" | "summary";
export interface Card {
  readonly status: string;
  /** Milliseconds from the request to the first snapshot with this group. */
  readonly shown: Readonly<Partial<Record<Group, number>>>;
}
declare global {
  interface Window {
    openCard(groups: readonly Group[]): Promise<Card>;
    /** Opens slow cards and, once their fast group is there, one card without the slow group. */
    openBeside(slowCards: number): Promise<{
      readonly fast: Card;
      readonly slowDoneBefore: number;
      readonly slow: readonly Card[];
    }>;
  }
}

const client = createPqeClient({ endpoint: "/v1/query/ndjson", format: "ndjson" });
function open(groups: readonly Group[]) {
  const store = client.createStore({
    contract: customerContract,
    groups,
    clientBudgetMs: 22_000,
  });
  const started = performance.now();
  const shown: Partial<Record<Group, number>> = {};
  const fastShown = new Promise<void>((resolve) => {
    store.subscribe(() => {
      for (const { group } of store.getSnapshot().execution.patches) {
        shown[group as Group] ??= performance.now() - started;
      }
      if (shown.orders !== undefined || store.getSnapshot().error !== null) {
        resolve();
      }
    });
  });
  const done = store.run({ id: "7" }).settled.then((): Card => {
    const { status, error } = store.getSnapshot();
    return { status: error ?? status, shown };
  });
  return { fastShown, done };
}
window.openCard = (groups) => open(groups).done;
window.openBeside = async (slowCards) => {
  const cards = Array.from({ length: slowCards }, () => open(["orders", "summary"]));
  let slowDone = 0;
  for (const card of cards) {
    void card.done.then(() => slowDone++);
  }
  await Promise.all(cards.map((card) => card.fastShown));
  const fast = await open(["orders"]).done;
  const slowDoneBefore = slowDone;
  return { fast, slowDoneBefore, slow: await Promise.all(cards.map((card) => card.done)) };
};
