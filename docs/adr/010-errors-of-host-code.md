# ADR 010: errors of host code reach the host

Date: 24 December 2026. Status: **accepted** by the owner and implemented.

## Context

When a loader, `authorize` or `identity` throws, PQE answers with a fixed public code and drops the error. That is right for the client and wrong for the developer: nothing in the process says what happened. "Today" below means the state before this change. 23 typical cases were run over HTTP against that code. In all 17 programming errors, the only traces are the public code and the telemetry reason `other`:

| Mistake                                                      | What the client gets               | What the host sees |
| ------------------------------------------------------------ | ---------------------------------- | ------------------ |
| `TypeError` in `identity`, `authorize` or the root           | 500 `INTERNAL_ERROR`               | `other`            |
| One of them returns a wrong shape, or the root too many rows | 500 `INVALID_…_RESULT`             | `other`            |
| `TypeError` in a group                                       | 200, the group is `INVALID_RESULT` | `other`            |
| A group returns a string instead of a number                 | The same                           | `other`            |
| A source of the host rejects with an error                   | The same                           | `other`            |
| A misspelled source name in `context.call`                   | The same                           | `other`            |

A user who is not signed in (401) or has no access (403) also gives `other`, so the metric does not even show that something is broken. Group errors are the worst case: the status is 200 and one block of the page stays empty.

## Decision

**1. One hook, `onError`,** in the engine options and in `createPqe`:

```ts
const pqe = await createPqe({
  // …
  onError: ({ error, requestId, query, stage, group }) =>
    logger.error({ err: error, requestId, query, stage, group }),
});
```

- `error` is what the host code threw. If PQE refused a returned value, it is the refusal, with the reason as `cause`; for a group it is the schema error itself.
- `stage` is `request`, `identity`, `authorization`, `root`, `group` or `engine`. `group` is the name of the group or `null`.
- `requestId` is the one that the client has in `x-pqe-request-id`, in the problem document and in every event.
- The report holds no tenant, user, input or evidence.

**2. What is reported.** Every failure that a correct application does not produce, once per request, or once per failed group. The rule is a closed list of expected failures; everything else is reported, so an unknown code is never silent.

| Expected, not reported                                                                                                   | Reported                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Refusals: bad request, 401, 403, 404, 429; `QueryRejection` thrown by the host with one of these codes                   | Any other exception of host code or of a source                                                                                                                 |
| Overload, an open breaker, a source that is switched off, closed or in debt                                              | A wrong shape from `identity`, `authorize`, the root, a group or a source                                                                                       |
| Deadlines, a client that has left, shutdown                                                                              | Wrong use of the context: an undeclared source, which the report names, or a second call                                                                        |
| `UPSTREAM_TIMEOUT`, and `UPSTREAM_ERROR` without a reason: an outage would report every request, and telemetry counts it | `UPSTREAM_ERROR` with a reason, which an adapter gives only when the host's own request was wrong: today invalid SQL in PostgreSQL                              |
|                                                                                                                          | A response above its limit; a defect of the engine; a body that another parser has already read, if the host gave no `next`; an exception of a metrics callback |

**3. The reason is kept.** `QueryRejection`, `SourceFailure` and the internal failure class accept a `cause`. Refused results of `identity`, `authorize` and the root carry the schema error; a thrown value that is not an `Error` becomes the cause of one. The adapters attach why they refused a row, a message or an input, which all five drop today. PostgreSQL also attaches the SQLSTATE and message of class 42, which covers unknown columns and tables, syntax and missing privileges. Such a message names parts of the statement, not parameters, unless a function in the database builds SQL from them. No adapter passes on a driver error or a response body. Public answers are built from the code alone, as before.

**4. `createPqe` logs by default.** Without `onError` it writes to `console.error`; a silent facade would keep the problem for exactly the people it is made for. The engine without the facade stays silent, as today.

```text
[pqe] card.v1, group price, request 0198…
TypeError: Cannot read properties of undefined (reading 'price')
    at load (…/card.ts:41:18)
```

- **Only messages and stacks**, of the error and up to four causes, 8 KiB each. Other properties are left out: HTTP clients attach the request with its `Authorization` header to their errors, and `console.error(error)` prints it.
- **At most three entries per place and 10 seconds.** A place is a query with its stage and group, so one broken loader cannot hide another. The next entry says how many were left out. No timer, and no more places than the registered queries have.
- `onError: () => {}` turns it off. An own `onError` gets every report without a limit.

**5. The hook cannot change a request.** It runs synchronously, like telemetry. An exception or a rejected promise from it is ignored.

## Evidence

Before the implementation, a prototype outside the repository, in a copy of the sources: about 70 new lines and small changes in seven files. It type-checks, and the 543 existing tests of the engine, sources and facade pass unchanged.

- **The 23 cases:** each of the 17 programming errors gives exactly one report with the right stage and the original error. The six others give none: one success, four expected failures and one late error (see "Not covered").
- **A gap found on the way:** the first rule listed what to report and missed the misspelled source name. That is why the list is of the expected failures.
- **All 39 internal failure codes:** every one that is answered with 500 is reported, except cancellation, shutdown and two codes that never reach a request-level answer. `INVALID_RESULT` is reported although a root answers it with 502.
- **Secrets:** for an error that carries a request with a token, `console.error(error)` prints the token and the default log does not. Schema errors do not repeat values. The exception is the name of an unexpected key.
- **Flood:** 100,000 errors of one place within 10 seconds give 3 entries.

## What changes for existing users

Nothing without `onError`. `createPqe` is not released yet, so its default surprises nobody; after a release the same default would be a change of behaviour. Public codes, statuses and outcome classification stay the same.

## Risks

- **A message can contain data**, for example a value that a database driver quotes. The default log writes it, as any framework does. A host with stricter rules passes its own `onError`. [The security rules](../engineering/security.md#errors-telemetry-and-logs) get this exception in writing.
- **A slow hook slows the request**, like slow telemetry. [The guide](../../packages/README.md#errors-in-your-code) says so.

## Not covered

- **Errors after the answer.** If a loader fails after its timeout or after the client has left, the failure is already decided and the late error is dropped. Reporting it would log every cancelled `fetch`.
- **Failures of an upstream**, including wrong SQL in MySQL, which its adapter classifies as `UPSTREAM_ERROR` without a reason. More reasons need a review per adapter of what they may contain; that belongs to simpler sources, [roadmap item 33](../roadmap.md#high-level-api).
- **The public code of a group that throws** stays `INVALID_RESULT`. `INTERNAL_ERROR` would fit better, but it changes the classification that clients see.
- **A separate telemetry reason** for refusals and defects, which today share `other`.
- **Errors of observers** (`telemetry`, `onDrain`, `onTerminal`) stay contained and silent.

## Alternatives

| Alternative                                   | Why not                                                                                                                       |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| A method of the `Telemetry` port              | Its records are strict and hold no free text, which is a security rule. Mixing raw errors in would end up in exported metrics |
| No default log in `createPqe`                 | The person who needs the message most does not know the option yet                                                            |
| Log everything without a limit, like Express  | A broken loader under load writes thousands of stacks per second, and `console.error` can block the process                   |
| `console.error(error)`                        | Prints attached requests with their credentials                                                                               |
| Pass errors to `next(error)` of the host      | PQE has already sent its answer, and a failed group is not a failed request                                                   |
| Show the message to the client in development | A second behaviour that can reach production by a wrong variable                                                              |

## Verification

- `tests/pro-error-report.test.ts`, over real HTTP on loopback: 18 defects on the stream and, where they apply, on the enrichment route, each with exactly one report, its place and its reason, and nothing private in the answer; expected failures, a client that leaves and a hook that fails; a defect inside and one outside the engine; every known code against its public status; content and limits of the default log.
- `tests/pro/postgres-error-report.test.ts`, PostgreSQL 17 and 18 over TLS in CI: an unknown column and a wrong row schema reach `onError` with their reason, and the connection stays usable. The adapter tests of HTTP, gRPC, MySQL and Redis check the reason of a refusal.
- Seven deliberate breaks of the change were tried in copies. Six made a test fail. The seventh removed a check that turned out to be unnecessary, so it is gone.

**One detail differs from the first text of this decision.** It said that PostgreSQL passes driver errors on, so that wrong SQL would be reported without further work. That was wrong: the adapter replaced every driver error with a bare `UPSTREAM_ERROR`, and the prototype had tried only a source that rejects by itself. The reason for SQLSTATE class 42 was added to keep what the decision promised. The public code is still `UPSTREAM_ERROR`.
