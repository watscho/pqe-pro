"use client";

import { useNextQuery } from "@pqe-pro/next/client";
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { contract } from "./contract.mjs";

export function Panel() {
  const { store, snapshot } = useNextQuery(contract);
  const router = useRouter();
  useEffect(() => {
    window.pqeStore = store;
  }, [store]);
  const { initial, patches } = snapshot.previousData ?? snapshot.execution;
  return (
    <main>
      <p id="status">{snapshot.status}</p>
      <p role="status">{snapshot.previousData ? "Refreshing" : ""}</p>
      <p id="request">{initial?.requestId}</p>
      <p id="item">{initial?.page.items[0].title}</p>
      <p id="group">{patches[0]?.items[0].result.value.count}</p>
      <button
        id="refresh"
        onClick={() => store.run({})}
      >
        Refresh
      </button>
      <button
        id="navigate"
        onClick={() => router.refresh()}
      >
        Reload page
      </button>
    </main>
  );
}
