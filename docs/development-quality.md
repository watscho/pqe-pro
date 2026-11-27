# Development quality gates

Date: 26 October 2026. Applies to maintained source, tests, build/verification scripts and project documentation. Historical evidence and generated outputs retain their original bytes.

## Toolchain and commands

Exact development dependencies are pinned in package.json/package-lock.json: ESLint 10.13.0, @eslint/js 10.0.1, typescript-eslint 8.72.0, eslint-config-prettier 10.1.8, globals 17.13.0 and Prettier 3.9.10. They support the project's pinned Node 24 and TypeScript 6.0.3 family. Installation uses npm with package lifecycle scripts disabled; no runtime dependency was added for these tools.

| Command                    | Purpose                                                                                |
| -------------------------- | -------------------------------------------------------------------------------------- |
| npm run check              | Lint, format check, strict server/browser/E2E typechecks and inward architecture check |
| npm run lint               | ESLint with zero allowed warnings                                                      |
| npm run lint:fix           | Apply supported lint fixes; review behavioral changes before accepting them            |
| npm run format             | Format maintained files with Prettier                                                  |
| npm run format:check       | Verify formatting without writing                                                      |
| npm run typecheck          | Strict platform-specific TypeScript checks                                             |
| npm run check:architecture | Check inward dependencies and prevent Execution importing Catalog                      |
| npm test / npm run build   | Invariant tests and browser bundle inspection                                          |

Run database/browser/fault suites separately and serially according to AGENTS.md; the fast quality command never starts a fault or touches a database. No Git hook, deployment, network update or auto-publication is hidden in a quality command.

## Rule profile

Use ESLint's recommended JavaScript rules and typescript-eslint strictTypeChecked plus stylisticTypeChecked for all maintained TypeScript. Type information comes from the actual server/browser/E2E projects. Rules reject explicit/unsafe any propagation, unchecked promise ownership, misused async callbacks, non-Error throws, unsafe assertions, deprecated APIs, unnecessary casts and inconsistent type imports. Additional JavaScript checks cover equality, const/var, object shorthand, eval and dynamic function construction. Domain/application imports have explicit ESLint restrictions as well as the independent architecture checker. The repository's existing strict compiler settings remain enabled.

The profile is deliberately compatible with Prettier: `eslint-config-prettier` disables conflicting layout rules, followed by an explicit override for the code-shape rules described below. Prettier owns whitespace, quotes, line wrapping and trailing commas. It runs separately from ESLint, with no formatter plugin inside the linter. .editorconfig records UTF-8, LF, final newlines and two-space indentation.

Two test-only adjustments are explicit: require-await is disabled for async port doubles, and no-unnecessary-condition is disabled for runtime witnesses/controlled state transitions that intentionally exceed static narrowing. Unsafe any/promise/assertion rules remain active in tests. Production stream loops may use literal while(true) with explicit EOF, byte, deadline and cancellation bounds; this does not permit unbounded source admission. The ASCII control-character validation regex has one documented no-control-regex exception because rejecting those characters is its intended purpose. Do not add unexplained suppressions or weaken a gate to pass a run.

No universal "all" preset is claimed: mutually conflicting style rules, framework plugins for frameworks not used here, and rules unrelated to this project add noise. The selected strict typed rules, runtime schemas, DDD import checks and executed resource/isolation tests complement each other.

## Readability conventions

Prettier uses 100 columns, two spaces, semicolons, double quotes, trailing commas and LF. JSX attributes use one attribute per line; multiline object intent is preserved. These settings apply to maintained TypeScript, TSX, JavaScript, CSS and HTML. Generated distributions and historical evidence remain excluded.

ESLint independently enforces one variable declaration per statement, one statement per line and braces for every control-flow body. An explicit final rule block restores these code-shape rules after `eslint-config-prettier`; formatter compatibility must not silently disable them. Prettier still owns whitespace and wrapping. The same strict unsafe-value, promise, schema and dependency rules remain active for TSX.

Prefer ordinary branches over nested conditional expressions when the decision is easier to name. Use guard clauses, descriptive handler names and blank lines between phases. Keep resource ownership and release paths visible. Extract components and use cases along responsibility boundaries; do not create arbitrary wrappers or blanket function-size limits.

Reference views use JSX components for controls, query ownership, timelines and validated results. The engine facade owns shared registration/admission; `ExecutionOwner` owns one request's lifecycle. The architecture checker parses TypeScript and TSX imports, exports, dynamic imports and literal `require` calls, including presentation/React boundaries.

Packed-consumer fixtures use separate rendering/import scripts rather than inline evaluation strings. Their Playwright callbacks run in a browser context, so those specific JavaScript test files declare browser globals; this does not relax production TypeScript checks. DOM commit timing is intentionally sampled in a layout effect because it measures a committed render rather than deriving state from props.

## Evidence and maintenance

Ignore node_modules, runtime state, browser caches, generated bundles, Playwright outputs and docs/evidence in both tools. Prettier also leaves the npm-owned lockfile untouched and does not reformat embedded Markdown code examples. Technical prose stays English. Formatting the maintained source does not retroactively change the source manifests of previous soak/fleet runs or authorize regenerating their evidence.

Generated operations evidence and the exact sealed `docs/security/2026-10-26-prefreeze/`, `docs/security/2026-10-26-integrated/` and `docs/security/metadata-correction/` artifacts are also excluded from formatting. Their bytes/hashes are assessment evidence; maintained handoffs, source, rules, runbooks and qualification tooling remain checked. A separate strict `tsconfig.qualification.json` checks Node-driven Playwright/soak tooling with both Node and DOM APIs. Production server compilation retains its Node-only library boundary; no `skipLibCheck`, unsafe-type or promise rule is disabled to accommodate browser-tool declarations.

The initial adoption also removes unsafe JSON access from browser tests through existing runtime schemas, gives iterators explicit completion types, verifies concrete DOM element types and removes redundant/deprecated constructs. Assertions, timeout thresholds and resource budgets are retained. Current regression commands and source hashes are recorded with the coordinator-recovery evidence. The previous 30-minute soak was not repeated for this formatted source revision.

## Primary references

- [typescript-eslint shared configurations](https://typescript-eslint.io/users/configs/) and [supported versions](https://typescript-eslint.io/users/dependency-versions/).
- [Prettier integration with linters](https://prettier.io/docs/integrating-with-linters) and [ignoring generated files](https://prettier.io/docs/ignore).

The exact reviewed upstream notice manifest `ops/containers/base-attribution/integration-manifest.json` is excluded from formatting. Its original manifest and content-addressed payloads are cryptographically pinned, validated with bounded regular-file reads and included in the source freeze and image contexts. Reformatting these copied third-party declarations would invalidate their provenance. The maintained loader, corruption tests, build/consumer bindings and integration documentation remain checked.

Sealed `docs/security/attribution-operations/` reports and captured audit artifacts also retain their original bytes. The maintained root handoff is explicitly included in Prettier. ESLint excludes only that generated `artifacts/` subtree, including the captured audit script; its source hash and executed evidence remain available for independent reproduction. Maintained qualification tooling and application code retain all readability and unsafe-value rules.

The same exact generated-artifact policy covers the terminal-fault and final-candidate security assessment directories. Their maintained root handoffs remain checked. These paths are declared before the final freeze so subsequent sealed assessment output can be retained without editing quality configuration during measurement.
