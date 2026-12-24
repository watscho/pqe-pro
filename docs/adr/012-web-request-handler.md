# ADR 012: a handler for Web `Request` and `Response`, first for Next.js

Date: 24 December 2026. Status: **accepted**, implemented in `main`, not released.

## Context

`pqe.handler` needs Node's request and response. A Next.js route handler gets a Web `Request` and returns a `Response`, so it cannot use it. Today a Next.js application has three ways, none of them good:

- `executeNextQuery` in a page gives the complete result, without progress.
- A second HTTPS server beside Next.js needs its own port, certificate and sign-in.
- An API route of the old Pages Router works with `pqe.handler` if its body parser is off and the path is rewritten by hand.

Streams, shutdown and modules behave differently in Next.js. The following was measured with Next.js 16.5.1 in production builds of Webpack and Turbopack, unless noted.

| Question                                         | Observation                                                                                                                                       |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Does a chunk reach the browser at once?          | Yes. Next.js neither buffers nor compresses it, because the response says `no-transform`                                                          |
| Is there backpressure?                           | Yes. Without a buffer of its own, the stream is asked for the next chunk only after the last one was written                                      |
| Is a closed tab noticed?                         | Yes, within a few milliseconds, through the stream and through `request.signal`                                                                   |
| How does a stream end that breaks off?           | The connection closes without the final HTTP chunk, so the browser sees an interruption                                                           |
| How many copies of a module are there?           | One per route, page and `instrumentation.ts`, up to three. Each would create its own PQE, with its own limits and database connections            |
| When does a module run?                          | Also during `next build`, in several processes. A PQE created there would connect to the database                                                 |
| What if the start in `instrumentation.ts` fails? | Next.js keeps listening and answers every request of the application with 500, also after the database is back                                    |
| Do the source packages survive the bundler?      | With Turbopack, the default, `@pqe-pro/source-postgres` fails to load. It works if the package stays outside of the bundle                        |
| Is it enough to keep only the sources outside?   | No. Then PQE exists twice, and the outage of a service is reported as an invalid result of the host's code. All server packages must stay outside |

## Decision

**1. `pqe.fetch(request)` returns a `Response`** with the same three routes, protocol, limits and deadlines as `pqe.handler`.

```ts
// lib/pqe.ts
import { sharedPqe } from "@pqe-pro/next";

export const pqe = sharedPqe(() =>
  createPqe({
    queries: [board],
    sources: (host) => [new RestSource({ id: "shop", url, routes }, host)],
    identity: async (request: Request) => userOf(request), // or cookies(), or your auth library
    memoryBytes: 256 * 1024 * 1024,
  }),
);

// app/api/pqe/v1/[...route]/route.ts
export const POST = async (request: Request) => (await pqe()).fetch(request);

// next.config.mjs
import { serverPackages } from "@pqe-pro/next/config";
export default { serverExternalPackages: [...serverPackages] };
```

- **The type of `identity` decides.** With a Web `Request` the instance has `fetch`, with a Node request `handler`; the other one does not compile. A host with an `IdentityPort` writes `createPqe<Request>`.
- **The path counts from `/v1`.** The router of the host has already chosen this route, so `/api/pqe/v1/query/ndjson` works without a setting. Everything else gets 404.
- **`fetch` always answers.** An aborted request or a shutdown before the response gives 503. A body that was already read gives 500 and a report to `onError`, as in `handler`.
- The connection belongs to the host: `fetch` sets no `connection` header.

**2. A chunk counts as delivered when the host asks for the next one.** The stream buffers nothing. If the host asks for nothing within the present write limits (250 ms, 100 ms at the end), the response is interrupted and the work is cancelled. That also covers a host that never reads the response.

Two things are weaker than with Node, because a Web stream does not show them:

- `finished` means that the host took every byte, not that the operating system did.
- When a client stops reading, PQE releases its work after 250 ms, but Next.js keeps the connection, with at most one event in memory, until the client reads on or leaves. `pqe.handler` closes the connection itself.

**3. `sharedPqe(create)` in `@pqe-pro/next`** keeps one instance per process.

- It creates the instance at the first request, never during the build. A page that asks for it during the build becomes dynamic, as with `connection()`.
- A failed start is not kept: the next request tries again, and simultaneous requests share one attempt.
- In development the newest code wins. After an edit the next request gets a new instance, and the old one drains and closes. The same happens when Next.js compiles another route, because its copy of the module looks like an edit. Without this rule an edited loader would have no effect until a restart, or every edit would leave database connections behind.

**4. `serverPackages` in `@pqe-pro/next/config`** is the list of PQE packages that must stay outside of the bundle. A test compares it with the packages of the repository, so that a new one cannot be forgotten.

**5. The guide explains the shutdown.** Next.js finishes its requests on `SIGTERM` and then ends the process. A few lines in `instrumentation.ts` close PQE at the same time through `close()` of the shared function, which creates nothing if no instance runs. Next.js does not wait for it. `pqe.close()` is not called automatically, because a library should not add handlers for signals.

## Evidence

A prototype outside the repository came first: 180 new lines for Web requests, and the handler works on a small interface with one implementation for Node and one for the Web. The 1561 tests of the fast suite passed unchanged on it. Its measurements:

- **Next.js, both bundlers:** the first event after 9 to 13 ms and the last after 130 to 135 ms, the same as through the Node handler (10 and 132 ms). 401, 404, 413, 415 and 400 as with Node. A body that never arrives gives 504 after 205 ms.
- **Cancellation:** a client that leaves cancels all three running calls, and nothing stays owned.
- **Without a framework:** 12 cases, among them a response that nobody reads, a reader that stops after one chunk, an endless body and `close()` during a response. Two of them found defects of the first version: a request that was already aborted never got an answer, and a waiting body was not given up at its deadline.
- **`cookies()` of Next.js** inside `identity`, the root and the groups: 800 requests of 800 users, 16 at once over a source with 3 places, 4800 checks and never the user of another request.
- **`sharedPqe`:** one instance for the route, the page and `instrumentation.ts`. In `next dev` three versions of a loader took effect at once, and only one instance was left each time.
- **Shutdown:** a running request finishes, PQE closes its sources, and Next.js exits with 143.
- **The present Next.js test application** also works with Turbopack; our test covers only Webpack so far.

The implementation repeats these checks as tests, except for the timings and the run with 800 users, which became one with 12. It adds what the prototype had left open:

- **Chromium and WebKit** against the new route, with both bundlers: the fast group is on the screen while the slow one still runs, and a closed tab ends its work on the server.
- **A page and a route on one instance**, although Next.js copied the module. The first version failed here: `next build` renders a page once and created an instance. The build now makes the page dynamic instead.
- **PostgreSQL inside Next.js**, in CI against the real TLS servers: PostgreSQL 17 with Webpack, 18 with Turbopack. Four tenants read through a page and a route at once and see only their own rows, wrong SQL is recognized as such, and all connections belong to one instance.

**Not tried:** any host other than Next.js.

## What changes for existing users

Nothing. `handler`, `listen`, `QueryServer`, `readRequestBody` and `writeBounded` keep their behaviour, and there is no new dependency.

## Risks

- **A host that delays the response** by more than 250 ms after `fetch` returned loses it. The guide says to return it at once.
- **Limits count per process.** On platforms that start many small processes, every one has its own limits and database connections. The guide recommends `next start` or a container and names this limit.
- **Next.js can change its internals.** The consumer test runs against the locked version with both bundlers and checks delivery, cancellation and the end of a broken response.

## Not part of this

- The Edge runtime: PQE needs Node.
- Hono, SvelteKit, Remix, Bun and Deno. `fetch` uses only standard types and may work there, but the documentation promises only what a test covers. A test with one of them needs a new development dependency and the approval of the owner.
- A shorter call for `executeNextQuery` in pages.

## Implementation plan

1. The interface for a request and its response, the Node implementation, the present tests unchanged.
2. The Web implementation and `pqe.fetch`, with the 12 cases and the types as tests.
3. `sharedPqe` and `serverPackages`, with their tests.
4. The Next.js consumer test: both bundlers, a page and a route on one instance, Chromium and WebKit, cancellation, a reader that stops, shutdown, and `next dev` with an edit.
5. A build with PostgreSQL in Next.js in CI, against the real server.
6. Guide, package pages, changelog and the documentation site.

## Alternatives

- **Imitate Node's request and response on top of the Web ones.** Less change in our code, but every detail of Node's streams would have to be imitated, and proof of delivery is exactly where an imitation is wrong.
- **Recommend the Pages Router.** It works today without new code. It is the old router, `cookies()` and most sign-in libraries for the new one do not work there, and the path has to be rewritten by hand.
- **Only document `globalThis`.** Four lines, but they keep a failed start forever or show old code after an edit, and each host would find that out alone.
- **Recognize errors across copies of a package,** so that only the PostgreSQL source stays outside of the bundle. It changes all error classes of the core for a problem that one line of configuration solves.
