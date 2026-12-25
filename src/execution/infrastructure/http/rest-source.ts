import * as z from "zod";
import type { SourceContext, SourceOperation } from "../../application/generic-contracts.ts";
import { withSourceDefaults, type SourceHost } from "../../application/source-settings.ts";
import { TaskFailure } from "../../application/task-boundary.ts";
import { identifier } from "../../domain/query-model.ts";
import {
  HttpsService,
  httpsServiceShape,
  refused,
  sharesWithinCapacity,
  type HttpsServiceOptions,
} from "./https-service.ts";

const maximumUrlLength = 8192;
const settingsSchema = z
  .strictObject({ ...httpsServiceShape, routes: z.record(identifier, z.string().max(512)) })
  .refine(...sharesWithinCapacity);
export interface RestSourceOptions extends HttpsServiceOptions {
  /** `https:` with an optional path in front of every route. */
  readonly url: string;
  /** `product: "GET /products/{id}"`. Only `GET` and `POST`; the text is fixed at startup. */
  readonly routes: Readonly<Record<string, string>>;
}
/** The input of `context.call` for a `RestSource`. */
export interface RestCall {
  readonly route: string;
  /** One value for each `{name}` of the route. */
  readonly path?: Readonly<Record<string, string | number>>;
  /** A list repeats its name; `null` leaves the name out. */
  readonly query?: Readonly<
    Record<string, string | number | boolean | null | readonly (string | number | boolean)[]>
  >;
  /** JSON, only for `POST`. */
  readonly body?: unknown;
}
const scalar = z.union([z.string(), z.number(), z.boolean()]);
const callSchema = z.strictObject({
  route: identifier,
  path: z.record(z.string(), z.union([z.string().min(1), z.number()])).default({}),
  query: z.record(z.string(), z.union([scalar, z.array(scalar), z.null()])).default({}),
  body: z.unknown().optional(),
});

interface Route {
  readonly text: string;
  readonly method: "GET" | "POST";
  /** Literal text and names of places, alternating: `["/products/", "id", ""]`. */
  readonly parts: readonly string[];
}
interface RestTarget {
  readonly route: Route;
  readonly url: URL;
  readonly body: unknown;
}
function parseRoute(text: string): Route {
  const [, method, path] = /^(GET|POST) (\/[\w/.~{}:@!$&'()*+,;=-]*)$/u.exec(text) ?? [];
  const parts = path?.split(/\{([A-Za-z][A-Za-z0-9_]*)\}/u) ?? [];
  const names = parts.filter((_, index) => index % 2 === 1);
  const literal = parts.filter((_, index) => index % 2 === 0).join("0");
  if (
    (method !== "GET" && method !== "POST") ||
    /[{}]/u.test(literal) ||
    new Set(names).size !== names.length ||
    // `.` and `..` segments would make the address differ from the registered text.
    new URL(literal, "https://route.invalid").pathname !== literal
  ) {
    throw new Error(`INVALID_REST_ROUTE: ${text}`);
  }
  return Object.freeze({ text, method, parts: Object.freeze(parts) });
}

/** Reads JSON from one HTTPS service through registered routes. */
export class RestSource extends HttpsService {
  /** Origin and path in front of every route, without a trailing slash. */
  readonly #base: string;
  readonly #routes: ReadonlyMap<string, Route>;

  constructor(options: RestSourceOptions, host: Pick<SourceHost, "clock" | "generation">) {
    const config = settingsSchema.parse(withSourceDefaults(options, { capacity: 8 }));
    super("REST", config, host);
    const base = new URL(config.url);
    this.#base = base.origin + base.pathname.replace(/\/+$/u, "");
    this.#routes = new Map(
      Object.entries(config.routes).map(([id, text]) => [id, parseRoute(text)]),
    );
  }

  start(input: unknown, context: SourceContext): SourceOperation {
    return this.send(() => {
      const { route, url, body } = this.#target(input);
      return {
        url,
        method: route.method,
        ...(route.method === "POST" ? { body: body ?? {} } : {}),
        form: "rest",
        label: route.text,
      };
    }, context);
  }

  #target(input: unknown): RestTarget {
    const parsed = callSchema.safeParse(input);
    if (!parsed.success) {
      throw new TaskFailure("INVALID_RESULT", { cause: parsed.error });
    }
    const { path, query, body } = parsed.data;
    const route = this.#routes.get(parsed.data.route);
    if (!route) {
      throw refused(`UNREGISTERED_REST_ROUTE: ${parsed.data.route}`);
    }
    if (body !== undefined && route.method === "GET") {
      throw refused(`REST_BODY_WITHOUT_POST: ${route.text}`);
    }
    const url = new URL(this.#base + this.#pathname(route, new Map(Object.entries(path))));
    for (const [name, value] of Object.entries(query)) {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item !== null) {
          url.searchParams.append(name, String(item));
        }
      }
    }
    if (url.href.length > maximumUrlLength) {
      throw refused(`REST_URL_TOO_LONG: ${route.text}`);
    }
    return { route, url, body };
  }

  /** A value fills its place in the route and never changes the route. */
  #pathname(route: Route, values: ReadonlyMap<string, string | number>): string {
    const names = route.parts.filter((_, index) => index % 2 === 1);
    if (values.size !== names.length || !names.every((name) => values.has(name))) {
      throw refused(`REST_PATH_VALUES_DIFFER: ${route.text}`);
    }
    const changed = () => refused(`REST_PATH_VALUE_CHANGES_ROUTE: ${route.text}`);
    const pathname = route.parts
      .map((part, index) => {
        if (index % 2 === 0) {
          return part;
        }
        const value = String(values.get(part));
        // A service that decodes `%2F` before it routes would resolve these segments itself.
        if (/(?:^|[\\/])\.{1,2}(?:[\\/]|$)/u.test(value) || /\p{Surrogate}/u.test(value)) {
          throw changed();
        }
        return encodeURIComponent(value);
      })
      .join("");
    // Encoding keeps dots, so two values, or a value and the text around it, can still form `..`.
    if (new URL(pathname, this.#base).pathname !== pathname) {
      throw changed();
    }
    return pathname;
  }
}
