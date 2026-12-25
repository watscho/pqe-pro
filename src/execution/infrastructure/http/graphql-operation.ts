/** Texts and names cannot hold brackets that count, so they are taken as a whole. */
const token =
  /"""(?:\\"""|[^])*?"""|"(?:\\.|[^"\\\n\r])*"|#[^\n\r]*|[_A-Za-z][_0-9A-Za-z]*|[\s,\uFEFF]+|[^]/gu;
const closing: ReadonlyMap<string, string> = new Map([
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
]);
const name = /^[_A-Za-z]/u;

/**
 * Finds the only operation of a GraphQL document and returns its name, or `null` for one without a
 * name. PQE only reads, so the operation has to be a `query`. The service validates everything else.
 */
export function queryName(document: string): string | null {
  const open: string[] = [];
  const operations: (readonly string[])[] = [];
  let head: string[] = [];
  for (const [part] of document.matchAll(token)) {
    const closes = closing.get(part);
    if (closes !== undefined) {
      if (part === "{" && !open.length) {
        if (head[0] !== "fragment") {
          operations.push(head);
        }
        head = [];
      }
      open.push(closes);
    } else if (part === ")" || part === "]" || part === "}") {
      if (open.pop() !== part) {
        throw new Error("UNBALANCED_BRACKETS");
      }
    } else if (!open.length && !/^["#\s,\uFEFF]/u.test(part)) {
      head.push(part);
    }
  }
  if (open.length || head.length) {
    throw new Error("UNBALANCED_BRACKETS");
  }
  const [operation, ...more] = operations;
  // A document may leave out the word `query` in front of its only selection.
  const [kind = "query", called = ""] = operation ?? ["none"];
  if (more.length || kind !== "query") {
    throw new Error("EXPECTED_ONE_QUERY");
  }
  return name.test(called) ? called : null;
}
