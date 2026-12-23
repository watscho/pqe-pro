# Browser workspace rules

The rules a change must respect in the two browser workspaces of this repository: the delivery comparison and the reference workspace. Read this page before editing anything under `tests/delivery/browser`, `src/reference/presentation`, `src/browser`, `src/react` or `infra/reference`. Each rule gives its reason and the file that implements it.

## Purpose

Both workspaces are engineering tools. They exist to show, side by side, how the same query result reaches the page through three delivery variants, and to make the difference measurable. They are not product pages.

| Variant | What it does                                                                                             |
| ------- | -------------------------------------------------------------------------------------------------------- |
| B       | One ordinary JSON response that contains the complete result.                                            |
| C       | Progressive NDJSON: the required root first, then one patch per optional group, then a completion event. |
| D       | Two requests: a JSON response with the root only, then a second, separately authorized enrichment call.  |

What the workspaces must not suggest:

- The test server's fixed identity is not production authentication, and its simulator is not a delivery provider with a cancellation guarantee.
- Timings shown in the page are observations of one browser on one machine. Database and performance qualification are recorded separately ([testing.md](testing.md)).
- The test server's default catalog is seeded synthetic data read from a real local PostgreSQL database, with no images, so that the comparison measures data delivery. The page labels its source: PostgreSQL, or the fixture mode when that was selected explicitly.

## The two workspaces

| Workspace           | What it is                                                                                                    | Files                                                                                                                                                                                                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Delivery comparison | A registered query on loopback with three panels for B, C and D over the catalog query, behind a local Nginx. | `tests/delivery/browser/index.html`, `tests/delivery/browser/styles.css`, `tests/delivery/browser/panels.ts` (rendering and controls), `tests/delivery/browser/compare.ts` (transport and timing). Served by `tests/delivery/server.ts`; started by `npm run dev`. |
| Reference workspace | A React page over the generic engine: one panel, a variant selector and two domains.                          | `infra/reference/index.html`, `infra/reference/styles.css`, `src/reference/browser.tsx`, `src/reference/presentation/*.tsx`.                                                                                                                                       |

Shared client code that both a host application and the reference workspace use:

| File                                  | Role                                                                                         |
| ------------------------------------- | -------------------------------------------------------------------------------------------- |
| `src/browser/store.ts`                | `QueryStore`: owns runs, generations, the client deadline and subscriptions.                 |
| `src/browser/fetch-transport.ts`      | Transport for variants B and C.                                                              |
| `src/browser/comparison-transport.ts` | `twoRequestTransport` for variant D.                                                         |
| `src/react/hooks.ts`                  | `useQueryStore` and `useOwnedQuery`.                                                         |
| `src/protocol/progressive.ts`         | `ProgressiveReducer`: validates the event sequence and builds the snapshot that is rendered. |

`scripts/build.mjs` bundles `tests/delivery/browser/panels.ts` into `artifacts/delivery/app.js` and `src/reference/browser.tsx` into `artifacts/reference-browser/`. Both outputs are generated: never edit them. The build fails if a browser bundle would include server or infrastructure code.

The client library itself is described in [protocol-and-clients.md](../domains/protocol-and-clients.md), the local test server in [delivery-comparison.md](../domains/delivery-comparison.md) and the reference process in [reference-runtime.md](../domains/reference-runtime.md).

## Rules

### An engineering workspace

- **Controls are plain and labelled.** Every control has a visible label or an accessible name, and the experiment controls are grouped and named.
- **Timelines are comparable.** Each variant reports the same two moments, first rows and full result, in the same units and on the same scale.
- **Row order is stable.** The root page is revealed whole, and later results update each row in place. A row never moves or reflows when its optional data arrives. `renderDelivery` in `tests/delivery/browser/panels.ts` rewrites one cell of an existing row; `ResultsTable` in `src/reference/presentation/results-table.tsx` keys rows by entity ID.
- **Loading and failure are explicit.** A cell that is still waiting says so, and a cell that failed shows its code or reason. A missing value is never shown as zero, free or empty.
- **Status is announced.** Run status lives in an element with `role="status"` and `aria-live="polite"`; errors in the reference workspace use `role="alert"`.

Reason: the page is read by an engineer comparing behaviours, so anything that hides a state or makes two panels incomparable defeats its purpose.

<a id="text-rendering"></a>

### Text rendering of external content

- **Render every external string as text.** Product names, provider codes, reasons and error messages are assigned with `textContent` or rendered as React text children. Look up delivery cells with a map keyed by ID and static selectors. Never use `innerHTML`, `insertAdjacentHTML`, `dangerouslySetInnerHTML` or any other HTML sink for them.
- **Keep the comparison compatible with its content security policy.** The [entry point](../../tests/delivery/browser/panels.ts) configures Zod before creating schemas to avoid a dynamic code probe. It adopts the native delivery selector from a template because WebKit tries an inline style when it creates a select in an active document. Both browser projects check for policy violations on every journey.
- **Do not load remote assets.** The delivery comparison sends a content security policy that allows only its own origin, plus inline `data:` images (`tests/delivery/server.ts`).

Reason: catalog and provider strings are untrusted input; rendering them as markup is cross-site scripting. No lint rule checks this. It is a convention kept by review, and a search of `src` for the HTML sinks named above must stay empty.

### Timing is DOM commit, separate from paint and image readiness

- **Measure when the rows are committed to the DOM, and say so.** The reference workspace samples in a layout effect (`QueryPanel` in `src/reference/presentation/query-panel.tsx`) and labels the values "DOM commit" (`src/reference/presentation/query-timeline.tsx`). The delivery comparison records the time immediately after the synchronous DOM update (`runQuery` in `tests/delivery/browser/compare.ts`).
- **Do not present a commit time as a paint time**, and do not let image loading into the measurement.

Reason: the comparison is about data delivery. Paint and image decoding depend on the browser and the machine, and mixing them in makes the variants incomparable.

### Run generations and callbacks

- **Every run gets a new generation.** Starting a run increments the generation, aborts the previous run and resets the view.
- **Every callback checks the generation before it changes anything.** A late event from an aborted run must not touch the page. `run` in `tests/delivery/browser/panels.ts` guards each observer callback with `current()`; `QueryStore.run` guards each state change with `isCurrent()`.
- **A run owns its cleanup.** The store closes the response and clears its deadline timer in `finally`, limits the number of unsettled runs, and cancels everything on `dispose`. The delivery comparison aborts all runs on `pagehide`.
- **Changing the variant, the domain or the identity starts from a new store.** The reference workspace remounts the panel with a new key, which disposes the previous store.

Reason: without the generation check, a slow response from an earlier run overwrites the result of the current one. `tests/pro-browser-store.test.ts` covers stale generations and cleanup.

### A retry is a new request

- **A manual retry starts a new request with a new generation.** It never resumes, replays or continues an earlier stream.
- **Never merge two streams.** Events from different requests are never combined into one view. An end of stream without a completion event is never shown as a finished result: the delivery comparison marks the run interrupted and `QueryStore` reports an error.
- **No automatic retry and no automatic refetch.** A completed server-rendered snapshot is not fetched again on hydration (`useOwnedQuery` in `src/react/hooks.ts`).

Reason: protocol v1 has no replay or resume ([resource-ownership.md](resource-ownership.md)), and a merged view would show data that no single authorized request produced.

### Accessibility, motion and narrow screens

- **Keyboard and focus.** Every control is reachable and operable from the keyboard, and focus stays visible (`:focus-visible` rules in both stylesheets). When Cancel has focus at the end of a run, the reference panel moves focus to Run query before disabling Cancel. The results table wrapper, product lists and resource counters join the tab order only when they overflow.
- **Contrast.** Text and status colours keep readable contrast on their surfaces. State is never conveyed by colour alone; a cell also carries text.
- **Reduced motion.** Animation is brief and optional. Both stylesheets honour `prefers-reduced-motion: reduce`. In the delivery comparison (`tests/delivery/browser/styles.css`) it turns off every animation and transition, including the timeline width transition and the row appearance animation; the reference stylesheet has no animation and only resets `scroll-behavior`.
- **Narrow screens.** The layout must work on a phone-sized viewport without horizontal overflow of the page. Both stylesheets have narrow-width rules, and `tests/e2e/delivery.spec.ts` checks that the delivery comparison stays inside a mobile viewport.

### One rendering path for all variants

- **B, C and D render through the same code.** Only the transport differs. In the delivery comparison all three variants call the same `renderRoot` and `renderDelivery`. In the reference workspace each transport produces the same event sequence, which the same `ProgressiveReducer` validates and the same `ResultsTable` renders.

Reason: if one variant had its own rendering code, the comparison would measure that code instead of the delivery method.

## Visual design

The delivery comparison is a quiet workspace: warm neutral surfaces, dark ink typography, one blue accent, aligned columns, and the response timelines as the visual anchor. Its content runs in this order: experiment controls, the B, C and D comparison, product rows, then expandable resource observations and the note on what the page does and does not prove. Keep additions inside this scheme. These are design conventions; no tool checks them.

## Checking a UI change

Format, lint and type-check the changed files as for any other change ([development-workflow.md](../development-workflow.md)). The browser type-check uses `tsconfig.browser.json`, which `npm run typecheck` includes.

| What                                                           | Test                                                                                                                      |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Store generations, cancellation, cleanup, hydration            | `tests/pro-browser-store.test.ts` (fast)                                                                                  |
| Delivery comparison in real browsers, including a mobile width | [`npm run test:e2e`](testing.md#test-e2e) through Nginx in the CI `postgres` job                                          |
| Reference workspace in a real browser                          | `tests/pro/browser.test.ts` in [Nginx component CI](continuous-integration.md#nginx-integration) and the reference suites |
| Labels, roles, status, focus and contrast in both UIs          | [`npm run test:accessibility`](testing.md#test-accessibility) in the CI `consumers` job                                   |

The browser suites start services. Run them only inside an agreed testing stage, after reading [testing.md](testing.md).

## Known divergences

- **Accessibility coverage is targeted.** Browser tests inspect computed colours, keyboard behaviour and accessible names. They do not measure screen reader speech or cover every user preference. A manual check with assistive technology is still useful, particularly for concurrent status updates.
- **The archived plan described one UI.** `docs/archive/plans/lab-ui.md` described only the delivery comparison. The reference workspace was added later and follows the same rules with a simpler layout.
