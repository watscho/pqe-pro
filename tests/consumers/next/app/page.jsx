import { NextQueryBoundary } from "@pqe-pro/next/client";
import { run } from "./query.mjs";
import { Panel } from "./panel.jsx";
export default async function Page() {
  const seed = await run();
  return (
    <NextQueryBoundary
      seed={seed}
      endpoint="/query"
      clientBudgetMs={3000}
      previousData
    >
      <Panel />
    </NextQueryBoundary>
  );
}
