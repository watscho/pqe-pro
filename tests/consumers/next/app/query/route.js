import { run } from "../query.mjs";

export async function POST() {
  const { snapshot } = await run();
  return new Response(
    [snapshot.initial, ...snapshot.patches, snapshot.completion]
      .map((event) => JSON.stringify(event) + "\n")
      .join(""),
    {
      headers: {
        "content-type": "application/x-ndjson",
        "x-pqe-request-id": snapshot.initial.requestId,
        "x-pqe-protocol-version": "1",
        "cache-control": "no-store",
      },
    },
  );
}
