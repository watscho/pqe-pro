export type QueryRejectionCode =
  | "INVALID_REQUEST"
  | "INVALID_CURSOR"
  | "UNSUPPORTED_PROTOCOL"
  | "QUERY_NOT_FOUND"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "INVALID_IDENTITY_RESULT"
  | "INVALID_AUTHORIZATION_RESULT"
  | "INVALID_ROOT_RESULT";

/** Trusted application outcome. Public adapters choose status and sanitized presentation. */
export class QueryRejection extends Error {
  readonly code: QueryRejectionCode;

  constructor(code: QueryRejectionCode, options?: ErrorOptions) {
    super(code, options);
    this.code = code;
  }
}
