import { STATUS_CODES } from "node:http";
import { AdmissionError } from "../../application/admission.ts";
import { AuthorityError } from "../../application/authority-error.ts";
import { QueryRejection } from "../../application/query-rejection.ts";
import { TaskFailure } from "../../application/task-boundary.ts";
import type { PublicProblemCode } from "../../../protocol/problem.ts";

const statuses: Readonly<Record<PublicProblemCode, number>> = Object.freeze({
  INVALID_REQUEST: 400,
  INVALID_CURSOR: 400,
  UNSUPPORTED_PROTOCOL: 400,
  QUERY_NOT_FOUND: 404,
  NOT_FOUND: 404,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_ACCEPTABLE: 406,
  REQUEST_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  RATE_LIMITED: 429,
  OVERLOADED: 503,
  PREPARATION_TIMEOUT: 504,
  ROOT_TIMEOUT: 504,
  UPSTREAM_ERROR: 502,
  INVALID_IDENTITY_RESULT: 500,
  INVALID_AUTHORIZATION_RESULT: 500,
  INVALID_ROOT_RESULT: 500,
  INTERNAL_ERROR: 500,
});

export type ProblemCode = PublicProblemCode;

function rejectionCode(error: unknown): ProblemCode {
  if (error instanceof QueryRejection) {
    return error.code;
  }
  if (error instanceof AdmissionError) {
    return error.code === "DEADLINE_EXCEEDED" ? "PREPARATION_TIMEOUT" : "OVERLOADED";
  }
  if (error instanceof AuthorityError) {
    return "OVERLOADED";
  }
  if (!(error instanceof TaskFailure)) {
    return "INTERNAL_ERROR";
  }

  switch (error.code) {
    case "AUTHENTICATION_FAILED":
    case "IDENTITY_EVIDENCE_LIMIT":
      return "UNAUTHENTICATED";
    case "INVALID_GROUPS":
    case "INVALID_REQUEST":
      return "INVALID_REQUEST";
    case "INVALID_CONTENT_TYPE":
      return "UNSUPPORTED_MEDIA_TYPE";
    case "REQUEST_LIMIT":
    case "REQUEST_TOO_LARGE":
      return "REQUEST_TOO_LARGE";
    case "NOT_ACCEPTABLE":
      return "NOT_ACCEPTABLE";
    case "PREPARATION_TIMEOUT":
      return "PREPARATION_TIMEOUT";
    case "ROOT_TIMEOUT":
    case "UPSTREAM_TIMEOUT":
    case "DEADLINE_EXCEEDED":
      return "ROOT_TIMEOUT";
    case "UPSTREAM_ERROR":
    case "INVALID_RESULT":
      return "UPSTREAM_ERROR";
    case "RATE_LIMITED":
      return "RATE_LIMITED";
    case "OVERLOADED":
    case "SOURCE_DEBT":
    case "FEATURE_DISABLED":
    case "CIRCUIT_OPEN":
    case "ENGINE_NOT_READY":
      return "OVERLOADED";
    default:
      return "INTERNAL_ERROR";
  }
}

/** Error messages, causes, SQL, host contexts and upstream bodies have no public serialization path. */
export function publicProblem(error: unknown, requestId: string) {
  return problemDocument(rejectionCode(error), requestId);
}

/** RFC 9457 document for a fixed code; the title is the reason phrase of its status. */
export function problemDocument(code: ProblemCode, requestId: string) {
  const status = statuses[code];
  return Object.freeze({
    type: "about:blank",
    title: STATUS_CODES[status] ?? "Error",
    status,
    code,
    requestId,
  });
}

export function accepts(accept: string | undefined, contentType: string): boolean {
  if (accept === undefined) {
    return true;
  }
  const ranges = accept.split(",");
  if (ranges.length > 16) {
    return false;
  }
  let specificity = -1;
  let quality = 0;
  const [type] = contentType.split("/");

  for (const range of ranges) {
    const [media, ...parameters] = range.trim().toLowerCase().split(";");
    const matched = mediaSpecificity(media?.trim() ?? "", type ?? "", contentType);
    if (matched < 0 || matched < specificity) {
      continue;
    }
    let weight = 1;
    const qualities = parameters
      .map((value) => value.trim())
      .filter((value) => value.startsWith("q="));
    if (qualities.length > 1) {
      return false;
    }
    if (qualities.length === 1) {
      const value = qualities[0]?.slice(2) ?? "";
      if (!/^(?:0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?)$/u.test(value)) {
        return false;
      }
      weight = Number(value);
    }
    quality = matched === specificity ? Math.max(quality, weight) : weight;
    specificity = matched;
  }

  return quality > 0;
}

function mediaSpecificity(media: string, type: string, contentType: string): number {
  if (media === contentType) {
    return 2;
  }
  if (media === `${type}/*`) {
    return 1;
  }
  return media === "*/*" ? 0 : -1;
}
