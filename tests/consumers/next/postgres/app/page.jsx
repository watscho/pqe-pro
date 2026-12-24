import { randomUUID } from "node:crypto";
import { executeNextQuery } from "@pqe-pro/next";
import { contract, currentUser, pqe } from "../lib/pqe.js";

export default async function Page({ searchParams }) {
  const { engine } = await pqe();
  const { id } = await searchParams;
  const { snapshot } = await executeNextQuery(engine, contract, ["price"], () => ({
    requestId: randomUUID(),
    readIdentity: currentUser,
    readRequest: async () => ({
      protocolVersion: 1,
      query: contract.id,
      input: { id },
      defer: ["price"],
    }),
  }));
  return (
    <main>
      <p>image {snapshot.initial.page.items[0].image}</p>
      <p>price {snapshot.patches[0].items[0].result.value.minor}</p>
    </main>
  );
}
