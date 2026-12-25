import * as z from "zod";
import type { SourceContext, SourceOperation } from "../../application/generic-contracts.ts";
import { withSourceDefaults, type SourceHost } from "../../application/source-settings.ts";
import { TaskFailure } from "../../application/task-boundary.ts";
import { identifier } from "../../domain/query-model.ts";
import { graphqlCode, readGraphqlAnswer } from "./graphql-answer.ts";
import { queryName } from "./graphql-operation.ts";
import {
  HttpsService,
  httpsServiceShape,
  refused,
  sharesWithinCapacity,
  type HttpsServiceOptions,
  type ServiceCall,
} from "./https-service.ts";

const maximumRequestBytes = 16384;
/** Leaves at least 4 KiB of a request for the variables. */
const maximumOperationBytes = 12288;
const settingsSchema = z
  .strictObject({
    ...httpsServiceShape,
    operations: z.record(identifier, z.string()),
    serviceErrors: z.array(graphqlCode).max(32).optional(),
  })
  .refine(...sharesWithinCapacity);
export interface GraphqlSourceOptions extends HttpsServiceOptions {
  /** The `https:` address of the GraphQL endpoint. */
  readonly url: string;
  /** One `query` per name, such as `query Product($id: ID!) { … }`. The text is fixed at startup. */
  readonly operations: Readonly<Record<string, string>>;
  /** Error codes of this service that mean an outage or overload, next to the usual ones. */
  readonly serviceErrors?: readonly string[];
}
/** The input of `context.call` for a `GraphqlSource`. */
export interface GraphqlCall {
  readonly operation: string;
  readonly variables?: Readonly<Record<string, unknown>>;
  /** Keeps what arrived next to an error. Describe the answer with `graphqlPartial`. */
  readonly partial?: boolean;
}
const callSchema = z.strictObject({
  operation: identifier,
  variables: z.record(z.string(), z.unknown()).default({}),
  partial: z.boolean().default(false),
});
interface Operation {
  readonly query: string;
  readonly operationName?: string;
}

function parseOperation(id: string, query: string): Operation {
  if (Buffer.byteLength(JSON.stringify(query)) > maximumOperationBytes) {
    throw new Error(`GRAPHQL_OPERATION_TOO_LARGE: ${id}`);
  }
  try {
    const operationName = queryName(query);
    return Object.freeze({ query, ...(operationName === null ? {} : { operationName }) });
  } catch (error) {
    throw new Error(`INVALID_GRAPHQL_OPERATION: ${id}`, { cause: error });
  }
}

/** Reads from one GraphQL service through registered queries. */
export class GraphqlSource extends HttpsService {
  readonly #url: URL;
  readonly #operations: ReadonlyMap<string, Operation>;
  readonly #serviceErrors: readonly string[];

  constructor(options: GraphqlSourceOptions, host: Pick<SourceHost, "clock" | "generation">) {
    const config = settingsSchema.parse(withSourceDefaults(options, { capacity: 8 }));
    super("GRAPHQL", config, host);
    this.#url = new URL(config.url);
    this.#operations = new Map(
      Object.entries(config.operations).map(([id, text]) => [id, parseOperation(id, text)]),
    );
    this.#serviceErrors = config.serviceErrors ?? [];
  }

  start(input: unknown, context: SourceContext): SourceOperation {
    return this.send(() => this.#call(input), context);
  }

  #call(input: unknown): ServiceCall {
    const parsed = callSchema.safeParse(input);
    if (!parsed.success) {
      throw new TaskFailure("INVALID_RESULT", { cause: parsed.error });
    }
    const { operation, variables, partial } = parsed.data;
    const registered = this.#operations.get(operation);
    if (!registered) {
      throw refused(`UNREGISTERED_GRAPHQL_OPERATION: ${operation}`);
    }
    const body = { ...registered, variables };
    if (encodedBytes(body, operation) > maximumRequestBytes) {
      throw refused(`GRAPHQL_REQUEST_TOO_LARGE: ${operation}`);
    }
    const rules = { operation, partial, serviceErrors: this.#serviceErrors };
    return {
      url: this.#url,
      method: "POST",
      body,
      form: "graphql",
      label: operation,
      read: (answer) => readGraphqlAnswer(answer, rules),
    };
  }
}

function encodedBytes(body: object, operation: string): number {
  try {
    return Buffer.byteLength(JSON.stringify(body));
  } catch {
    // The message of `JSON.stringify` can name keys of the variables.
    throw refused(`GRAPHQL_VARIABLES_NOT_JSON: ${operation}`);
  }
}
