import * as z from "zod";

/** §13 fixed problem codes. A client never surfaces another code or any free text. */
export const publicProblemCodes = [
  "INVALID_REQUEST",
  "INVALID_CURSOR",
  "UNSUPPORTED_PROTOCOL",
  "QUERY_NOT_FOUND",
  "NOT_FOUND",
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "NOT_ACCEPTABLE",
  "REQUEST_TOO_LARGE",
  "UNSUPPORTED_MEDIA_TYPE",
  "RATE_LIMITED",
  "OVERLOADED",
  "PREPARATION_TIMEOUT",
  "ROOT_TIMEOUT",
  "UPSTREAM_ERROR",
  "INVALID_IDENTITY_RESULT",
  "INVALID_AUTHORIZATION_RESULT",
  "INVALID_ROOT_RESULT",
  "INTERNAL_ERROR",
] as const;
export type PublicProblemCode = (typeof publicProblemCodes)[number];

/** Pre-initial RFC 9457 document; the caller also checks status and request ID against the response. */
export const publicProblemSchema = z.strictObject({
  type: z.literal("about:blank"),
  title: z.string().min(1).max(64),
  status: z.number().int().min(400).max(599),
  code: z.enum(publicProblemCodes),
  requestId: z.string().regex(/^[a-zA-Z0-9._:-]{1,64}$/u),
});

/** A problem body is a flat object of five fields; anything larger is not a problem document. */
export const publicProblemMaxBytes = 4096;
export const publicProblemStructure = Object.freeze({
  maxDepth: 1,
  maxKeys: 8,
  maxArrayItems: 1,
  maxNodes: 16,
});
