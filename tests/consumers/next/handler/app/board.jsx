"use client";

import { useNextQuery } from "@pqe-pro/next/client";
import { useEffect } from "react";
import { contract } from "../lib/contract.js";

export function Board() {
  const { store, snapshot } = useNextQuery(contract);
  useEffect(() => {
    window.pqeStore = store;
  }, [store]);
  const { initial, patches } = snapshot.execution;
  const text = (group) =>
    patches.find((patch) => patch.group === group)?.items[0].result.value?.text;
  return (
    <main>
      <p id="status">{snapshot.status}</p>
      <p id="request">{initial?.requestId}</p>
      <p id="owner">{initial?.page.items[0].owner}</p>
      <p id="fast">{text("fast")}</p>
      <p id="slow">{text("slow")}</p>
    </main>
  );
}
