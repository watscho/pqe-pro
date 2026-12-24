import { randomUUID } from "node:crypto";
import { executeNextQuery } from "@pqe-pro/next";
import { NextQueryBoundary } from "@pqe-pro/next/client";
import { contract } from "../lib/contract.js";
import { currentUser, pqe } from "../lib/pqe.js";
import { Board } from "./board.jsx";

export default async function Page() {
  const { engine } = await pqe();
  const defer = ["fast", "slow"];
  const seed = await executeNextQuery(engine, contract, defer, () => ({
    requestId: randomUUID(),
    readIdentity: currentUser,
    readRequest: async () => ({
      protocolVersion: 1,
      query: contract.id,
      input: { slowMs: 1 },
      defer,
    }),
  }));
  return (
    <NextQueryBoundary
      seed={seed}
      endpoint="/api/pqe/v1/query/ndjson"
      clientBudgetMs={3000}
    >
      <Board />
    </NextQueryBoundary>
  );
}
