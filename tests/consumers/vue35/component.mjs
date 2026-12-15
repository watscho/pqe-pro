import { defineComponent, h, ref } from "vue";
import { useOwnedQuery, useQueryStore, usePqeClient } from "@pqe-pro/vue";
import { contract, initialSnapshot } from "./fixture.mjs";

export const observed = { opens: 0, closes: 0, aborts: 0, hold: false, store: null, client: null };

const Subscription = defineComponent({
  props: ["store"],
  setup({ store }) {
    const snapshot = useQueryStore(store);
    return () =>
      h(
        "small",
        { id: "subscription", "data-generation": snapshot.value.generation },
        snapshot.value.status,
      );
  },
});

export const Panel = defineComponent({
  props: ["initial"],
  setup({ initial }) {
    const child = ref(true);
    const client = usePqeClient();
    const { store, snapshot } = useOwnedQuery(() =>
      client.createStore({
        contract,
        groups: ["owner"],
        clientBudgetMs: 3000,
        initialSnapshot: initial ?? initialSnapshot(),
        previousData: true,
      }),
    );
    observed.client = client;
    observed.store = store;
    return () => {
      const visible = (snapshot.value.previousData ?? snapshot.value.execution).initial;
      return h("main", [
        h(
          "p",
          { id: "status", "data-generation": snapshot.value.generation },
          snapshot.value.status,
        ),
        h(
          "p",
          {
            id: "text",
            "data-request": visible?.requestId,
            "aria-busy": !!snapshot.value.previousData,
          },
          visible?.page.items[0]?.text ?? "",
        ),
        h(
          "button",
          {
            id: "refresh",
            onClick: () => {
              void store.run({ size: 1 }).settled;
            },
          },
          "Refresh",
        ),
        h(
          "button",
          {
            id: "toggle",
            onClick: () => {
              child.value = false;
            },
          },
          "Remove subscriber",
        ),
        child.value ? h(Subscription, { store }) : null,
      ]);
    };
  },
});
