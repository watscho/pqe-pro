import { fetchTransport } from "../../../src/browser/fetch-transport.ts";
import { twoRequestTransport } from "../../../src/browser/comparison-transport.ts";
import { parseNdjson } from "../../../src/protocol/byte-parser.ts";
import { ProgressiveReducer } from "../../../src/protocol/progressive.ts";
import { catalogContract } from "../../../src/catalog/application/public-contract.ts";
import { workItemsContract } from "../../../src/work-items/application/public-contract.ts";
import type {
  PublicContract,
  Schemas,
} from "../../../src/execution/application/generic-contracts.ts";
import type { Entity } from "../../../src/execution/domain/query-model.ts";
import {
  evidenceVersion,
  qualificationRequestId,
  transportCloseFailure,
  type AttemptResult,
} from "./model.ts";
import type { BrowserHarness, BrowserInput } from "./browser-contract.ts";
import { httpFailureOutcome } from "./browser-http-observation.ts";

let active = 0;
async function runQuery<I, B extends Entity, S extends Schemas>(
  contract: PublicContract<I, B, S>,
  input: I,
  groups: readonly string[],
  request: BrowserInput,
): Promise<AttemptResult> {
  active++;
  const started = performance.now();
  const abort = new AbortController();
  let cause: "cancelled" | "deadline" | undefined;
  let cancellationFired = false;
  let httpBoundaries = 0;
  let httpFailure: ReturnType<typeof httpFailureOutcome>;
  let rootRequestId: string | null = null;
  const requestIds: string[] = [];
  let firstMs: number | null = null;
  let fullMs: number | null = null;
  let rows = 0;
  let errorCells = 0;
  let skippedCells = 0;
  let overloadSkippedCells = 0;
  let outcome: AttemptResult["outcome"] = "invalid";
  let transportClose: AttemptResult["transportClose"];
  const element = document.createElement("section");
  element.setAttribute("aria-label", "Qualification attempt");
  document.body.append(element);
  const send: typeof fetch = async (url, options) => {
    httpBoundaries++;
    const response = await fetch(url, options);
    httpFailure = httpFailureOutcome(response.status) ?? httpFailure;
    const responseId = response.headers.get("x-pqe-request-id");
    if (responseId !== null) {
      requestIds.push(qualificationRequestId.parse(responseId));
      if (requestIds.length > 2 || new Set(requestIds).size !== requestIds.length) {
        throw new Error("QUALIFICATION_BOUNDARY_ID_MISMATCH");
      }
    }
    if (response.headers.get("x-pqe-proxy") !== "nginx") {
      throw new Error("OWNED_PROXY_WITNESS_MISSING");
    }
    return response;
  };
  const headers = () => ({ authorization: request.authorization });
  const transport =
    request.attempt.variant === "D"
      ? twoRequestTransport(contract, {
          rootEndpoint: "/v1/query/json",
          enrichmentEndpoint: "/v1/enrichment",
          headers,
          fetch: send,
        })
      : fetchTransport(contract, {
          endpoint: request.attempt.variant === "C" ? "/v1/query/ndjson" : "/v1/query/json",
          format: request.attempt.variant === "C" ? "ndjson" : "json",
          headers,
          fetch: send,
        });
  const deadline = setTimeout(() => {
    cause = "deadline";
    abort.abort();
  }, request.budgetMs);
  const cancellation = request.attempt.cancellationIntent
    ? setTimeout(() => {
        cancellationFired = true;
        cause = "cancelled";
        abort.abort();
      }, request.attempt.cancellationDelayMs)
    : undefined;
  let response: Awaited<ReturnType<typeof transport.open>> | undefined;
  try {
    response = await transport.open({ query: contract.id, input, defer: groups }, abort.signal);
    const reducer = new ProgressiveReducer(contract, groups, response.requestId);
    for await (const raw of parseNdjson(response.chunks, {
      maxEventBytes: contract.limits.maxEventBytes,
      maxResponseBytes: contract.limits.maxResponseBytes,
      maxEvents: groups.length + 2,
    })) {
      const event = reducer.accept(raw);
      if (event.type === "initial") {
        rootRequestId = qualificationRequestId.parse(event.requestId);
        if (requestIds[0] !== rootRequestId) {
          throw new Error("QUALIFICATION_ROOT_ID_MISMATCH");
        }
        rows = event.page.items.length;
        const fragment = document.createDocumentFragment();
        for (const item of event.page.items) {
          const card = document.createElement("article");
          const heading = document.createElement("h2");
          const content = document.createElement("pre");
          let label = item.id;
          if ("name" in item && typeof item.name === "string") {
            label = item.name;
          }
          if ("title" in item && typeof item.title === "string") {
            label = item.title;
          }
          heading.textContent = label;
          content.textContent = JSON.stringify(item);
          card.append(heading, content);
          fragment.append(card);
        }
        element.replaceChildren(fragment);
        firstMs = performance.now() - started;
      }
      if (event.type === "patch") {
        overloadSkippedCells += event.items.filter(
          (item) => item.result.status === "skipped" && item.result.reason === "overloaded",
        ).length;
      }
      if (event.type === "complete") {
        overloadSkippedCells +=
          event.pendingResolution.filter(
            (entry) => entry.result.status === "skipped" && entry.result.reason === "overloaded",
          ).length * rows;
        errorCells = event.summary.error;
        skippedCells = event.summary.skipped;
        outcome = event.status;
        element.setAttribute("data-outcome", outcome);
        fullMs = performance.now() - started;
      }
    }
    reducer.end();
    if (!reducer.snapshot.completion) {
      outcome = "interrupted";
    }
  } catch {
    if (cause) {
      outcome = cause;
    } else if (httpFailure) {
      outcome = httpFailure;
    } else {
      outcome = "invalid";
    }
  } finally {
    clearTimeout(deadline);
    if (cancellation !== undefined) {
      clearTimeout(cancellation);
    }
    try {
      await response?.close();
      transportClose = response ? "closed" : "not_opened";
    } catch (error) {
      transportClose = transportCloseFailure(error, abort.signal.aborted);
      if (transportClose === "aborted" && cause) {
        outcome = cause;
      } else {
        outcome = "interrupted";
      }
    }
    element.remove();
    active--;
  }
  return {
    evidenceVersion,
    rootRequestId,
    requestIds,
    outcome,
    firstMs,
    fullMs,
    elapsedMs: performance.now() - started,
    cancellationFired,
    transportClose,
    httpBoundaries,
    rows,
    errorCells,
    skippedCells,
    overloadSkippedCells,
  };
}
const harness: BrowserHarness = {
  active: () => active,
  run: (request) =>
    request.attempt.domain === "catalog"
      ? runQuery(
          catalogContract,
          {
            categoryId: "chairs",
            sort: "newest",
            pageSize: 18,
            deliveryContextId: `destination-${request.attempt.tenant}`,
          },
          ["reviews", "delivery"],
          request,
        )
      : runQuery(
          workItemsContract,
          { boardId: `board-${request.attempt.tenant}`, pageSize: 18 },
          ["activity", "owners", "labels", "audit"],
          request,
        ),
};
Object.defineProperty(window, "pqeQualification", { value: harness, writable: false });
declare global {
  interface Window {
    readonly pqeQualification: BrowserHarness;
  }
}
