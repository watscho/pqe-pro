# Development quality

The toolchain, the static checks and the code conventions of this repository. Read it before you write or review TypeScript and before you add a lint suppression. What an npm script really does is in [the command reference](engineering/commands.md). What each test suite proves and needs is in [the suite reference](engineering/testing.md); when each check runs during module work is in [the development workflow](development-workflow.md).

## Toolchain

| Item                 | What applies                                                                                                                                                                                            | Where it is set                                                                                                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node.js              | The exact version in `.nvmrc`; `engines` in `package.json` accepts the same major from that minor.                                                                                                      | `.nvmrc`, `package.json`. `.npmrc` has no `engine-strict`, so npm does not enforce the range.                                                                                   |
| Module system        | ES modules everywhere. There is no CommonJS entry point.                                                                                                                                                | `"type": "module"` in `package.json`; `module` and `moduleResolution` are `NodeNext` in `tsconfig.json`.                                                                        |
| TypeScript execution | Node runs `.ts` files directly by stripping the types. There is no loader and no transpile step.                                                                                                        | No script passes `--import` or `--loader`; `tsconfig.json` sets `erasableSyntaxOnly`, `noEmit` and the rest.                                                                    |
| Dependencies         | Exact versions with a lockfile. Install with `npm ci --ignore-scripts`.                                                                                                                                 | `.npmrc` sets `save-exact=true` and `ignore-scripts=true` by default. `package.json` pins workspace tool versions and `package-lock.json` records the resolved dependency tree. |
| Test runners         | `node:test` for the unit, contract, database, fault and PRO suites; the Playwright test runner for the local comparison journeys. `test:soak`, `test:consumers` and `benchmark` are plain Node scripts. | The `scripts` in `package.json`; `playwright.config.ts`.                                                                                                                        |
| Bundling and library | esbuild makes the browser bundles. The library is compiled once by `tsc` into `dist/` and laid out into one `dist/` per `@pqe-pro` package under `packages/`.                                           | `scripts/build.mjs`; `scripts/build-library.mjs` with `tsconfig.package.json`, `scripts/packages.mjs` and `packages/*/package.json`.                                            |
| Editor defaults      | UTF-8, LF, final newline, two spaces. Trailing whitespace is kept in Markdown only.                                                                                                                     | `.editorconfig`.                                                                                                                                                                |

What follows from running TypeScript without a loader:

- **Check the Node version first.** Only `scripts/verify-pro.mjs --execute` verifies the running Node. Every other command starts on whatever `node` the shell finds, and an older Node cannot load the `.ts` files. The `.mjs` scripts import `.ts` modules too, so they need the same Node.
- **Imports name the real file.** A relative import ends in `.ts` (`allowImportingTsExtensions`), and a type-only import is written as one (`verbatimModuleSyntax`).
- **Only erasable syntax compiles.** `erasableSyntaxOnly` rejects enums, namespaces and constructor parameter properties, because Node cannot strip them.
- **Node never executes `.tsx`.** React sources are bundled by esbuild (`scripts/build.mjs`, `scripts/test-consumers.mjs`, `tests/pro/performance/browser-driver.ts`) and type-checked by the browser program below.

## Type-check programs

`npm run typecheck` first runs `build:library` (about two seconds), because the consumer tests in the browser program import the packages by name and resolve their declarations under `packages/*/dist`; it then runs four `tsc --noEmit` programs one after another. Each extends `tsconfig.json`, which turns on `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `useUnknownInCatchVariables`, `noImplicitOverride`, `noFallthroughCasesInSwitch`, `noUnusedLocals` and `noUnusedParameters`, and keeps `skipLibCheck` off.

| Program                       | Libraries          | Covers                                                                                                                                                                                                                                    |
| ----------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tsconfig.server.json`        | ES2023, Node types | All of `src/` except `src/reference/browser.tsx` and `src/reference/presentation`; `tests/*.test.ts` and the Node suites under `tests/`, except the browser and performance files listed in its `exclude`.                                |
| `tsconfig.browser.json`       | ES2023, DOM, JSX   | `tests/delivery/browser`, `src/browser`, `src/react`, `src/protocol`, the domain and public-contract files that browser code imports, `src/reference/browser.tsx`, `src/reference/presentation`, and the TSX fixtures of the test suites. |
| `tsconfig.e2e.json`           | ES2023, DOM, Node  | `playwright.config.ts`, `tests/e2e`, `tests/pro/browser.test.ts`.                                                                                                                                                                         |
| `tsconfig.qualification.json` | ES2023, DOM, Node  | The reference-browser tooling under `scripts/qualification/`, `tests/pro/performance`, and the PRO tests that drive a browser from Node.                                                                                                  |

- A fifth file, `tsconfig.package.json`, is not part of `typecheck`. `npm run build:library` uses it to emit `dist/` with declarations, then copies into each `packages/<name>/dist/` only the modules that package owns (see [the public package surface](domains/package-surface.md)).
- No `.mjs` file is type-checked: there is no `checkJs`. A few `.mjs` modules that TypeScript imports have a hand-written `.d.mts` next to them under `scripts/qualification/`.
- A helper that no `include` pattern names, such as `tests/helpers.ts`, is checked only because an included file imports it.
- ESLint takes its type information from the same five programs (`parserOptions.project` in `eslint.config.mjs`): the four repository programs and `examples/board/tsconfig.json`. A new TypeScript file has to belong to one of them.

## Lint and format

### Scope of the npm scripts

`npm run lint`, `lint:fix`, `format` and `format:check` contain a literal `.` in their script text, and `npm test` contains its glob. npm appends extra arguments, so `npm run lint -- src/x.ts` still lints the whole repository and `npm run format -- src/x.ts` still rewrites it. For the files a task owns, call the tools directly:

```sh
node_modules/.bin/prettier --write <paths>
node_modules/.bin/prettier --check <paths>
node_modules/.bin/eslint --max-warnings 0 <paths>
node --test tests/<name>.test.ts
```

`npm run typecheck` has no scoped form; it always checks all five programs. Typed lint of a single file still loads those programs, and needs a current `packages/*/dist` (`npm run build:library`) when it covers a consumer test.

### What each tool covers

- **ESLint** (`eslint.config.mjs`) lints `**/*.{ts,tsx,mjs}`. TypeScript and TSX get the typed rules; `.mjs` files get the JavaScript rules only.
- **Prettier** (`.prettierrc.json`) formats everything that `.prettierignore` does not exclude, Markdown included: 100 columns, semicolons, double quotes, trailing commas, LF, one JSX attribute per line. It preserves prose wrapping and the author's choice of multi-line objects, and does not format code embedded in other files.
- Prettier owns whitespace, quotes and wrapping. ESLint has no formatter plugin, and `eslint-config-prettier` switches off the lint rules that would conflict.

### Files that keep their bytes

Generated output and sealed evidence are never formatted or linted, because their bytes and hashes are the record. The lists of record are `.prettierignore` and `globalIgnores` in `eslint.config.mjs`; change those files, not this page.

| Kind                              | Examples                                                                                                                                                        |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dependencies, caches, local state | `node_modules/`, `.cache/`, `.runtime/`, `package-lock.json` (Prettier only)                                                                                    |
| Build and test output             | `dist/`, `packages/*/dist/`, `artifacts/`, `artifacts/delivery/app.js`, `test-results/`, `playwright-report/`                                                   |
| Evidence and transfer bundles     | `docs/evidence/`, `docs/operations/evidence/`, `docs/handoff/`                                                                                                  |
| Sealed security assessments       | The assessment directories under `docs/security/`. Files re-included with `!` in `.prettierignore`, such as each later assessment's `handoff.md`, stay checked. |
| Copied third-party declarations   | `ops/containers/base-attribution/integration-manifest.json`, whose content is pinned by hash for its provenance                                                 |

Everything else is maintained source and stays checked, including `AGENTS.md`, `README.md` and the rest of `docs/`.

## Rule profile

- **Base.** ESLint's recommended JavaScript rules for every linted file, plus typescript-eslint `strictTypeChecked` and `stylisticTypeChecked` for TypeScript and TSX. `npm run lint` allows zero warnings.
- **What the typed rules reject.** Explicit `any` and unsafe use of `any` values, non-null assertions, floating and misused promises, throwing a value that is not an `Error`, unnecessary type assertions and conditions, deprecated APIs, `@ts-` comments that silence the compiler, and an ordinary import used only for types (`consistent-type-imports`; its autofix writes `import { type X }`).
- **Extra JavaScript rules.** `eqeqeq`, `no-var`, `prefer-const`, `object-shorthand`, `no-eval`, `no-new-func`.
- **Code shape.** `curly: all`, `one-var: never` and `max-statements-per-line: 1` are declared in a final block after `eslint-config-prettier`, so that formatter compatibility cannot switch them off.
- **Layering.** `no-restricted-imports` stops `.ts` files under `src/**/domain/` and `src/**/application/` from importing Node built-ins and outer layers. `scripts/check-architecture.mjs` checks more (re-exports, dynamic imports, literal `require` calls, React imports and the independence of `src/execution`); [the context map](domains/README.md) owns those rules.
- **Configured options.** Template literals may contain numbers; an arrow function may return a `void` expression in shorthand form.

There is no "all rules" preset. Framework plugins for frameworks the project does not use, and style rules that conflict with each other, are deliberately absent. No React lint plugin is configured.

<a id="justified-exceptions"></a>

## Register of justified exceptions

Every relaxation of the profile is listed here with its reason. Add a row before you add a suppression; do not weaken a rule to make a run pass.

| Exception                                                            | Where                                                                                        | Reason                                                                                                            |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `@typescript-eslint/require-await` is off                            | `tests/**` block in `eslint.config.mjs`                                                      | Test doubles implement asynchronous ports without awaiting anything.                                              |
| `@typescript-eslint/no-unnecessary-condition` is off                 | `tests/**` block in `eslint.config.mjs`                                                      | Runtime witnesses assert states that static narrowing considers impossible.                                       |
| Constant loop conditions are allowed (`allowConstantLoopConditions`) | TypeScript block in `eslint.config.mjs`                                                      | Stream readers use `while (true)` and leave on end of stream or a byte limit. It does not permit unbounded input. |
| `no-control-regex` is disabled on one line                           | `src/catalog/domain/public-model.ts`                                                         | The pattern exists to reject ASCII control characters at a boundary.                                              |
| Browser globals in four `.mjs` files                                 | `scripts/benchmark.mjs`, `scripts/test-consumers.mjs` and two files under `tests/consumers/` | Their Playwright callbacks run inside a browser page.                                                             |
| A layout effect records DOM commit times                             | `src/reference/presentation/query-panel.tsx`                                                 | A commit time is a measurement; it cannot be derived while rendering. Not a lint exception; kept for review.      |

The unsafe-value, promise and assertion rules stay active in tests. The two `no-control-regex` lines are the only `eslint-disable` comments in `src/`, `scripts/` and `tests/`, and there is no `@ts-ignore`, `@ts-expect-error` or `prettier-ignore` in them.

## Conventions

This is the single home of the readability and code-shape conventions. "Enforced" names the tool that fails when the rule is broken; "Review" means only a reader catches it. Contract, protocol and ownership rules are not repeated here: see the invariants in [AGENTS.md](../AGENTS.md), [resource ownership](engineering/resource-ownership.md) and the [domain pages](domains/README.md).

| Convention                                                                                                                                                                                                                             | Status                                                                                                    |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Strict TypeScript, ES modules, erasable syntax only.                                                                                                                                                                                   | Enforced: `tsconfig.json` through `npm run typecheck`.                                                    |
| No `any`, no non-null assertion, no silenced compiler error, no floating promise, no thrown non-`Error`.                                                                                                                               | Enforced: typed ESLint presets.                                                                           |
| One variable declaration per statement, one statement per line, braces around every control-flow body.                                                                                                                                 | Enforced: final block of `eslint.config.mjs`.                                                             |
| Layout: line width, quotes, commas, wrapping.                                                                                                                                                                                          | Enforced: `prettier --check` (`npm run format:check`).                                                    |
| `unknown` at an untrusted boundary, then explicit narrowing; discriminated unions for states.                                                                                                                                          | Review. The compiler types `catch` variables as `unknown`, and the lint rules reject use of `any` values. |
| No unchecked cast. A narrowing `as` needs a visible reason.                                                                                                                                                                            | Review. ESLint rejects only an assertion that changes nothing.                                            |
| No silent coercion.                                                                                                                                                                                                                    | Partly enforced: the typed rules on `+` and template literals. Otherwise review.                          |
| Descriptive names and guard clauses.                                                                                                                                                                                                   | Review.                                                                                                   |
| One blank line between logical phases: declarations and setup, parsing, validation, each independent early return, side effects, the final return.                                                                                     | Review. Prettier keeps blank lines but never adds them.                                                   |
| Prefer named conditions or ordinary branches to nested conditional expressions.                                                                                                                                                        | Review.                                                                                                   |
| Read every changed hunk after formatting. A clean formatter run does not make code readable.                                                                                                                                           | Review.                                                                                                   |
| Leave unrelated legacy code as it is, even where it breaks a review-only convention.                                                                                                                                                   | Review.                                                                                                   |
| Keep a use case, an adapter or a React view focused. Supporting schemas, types, constants, mappers and hooks go in files owned by the same boundary.                                                                                   | Review.                                                                                                   |
| Derive and export a DTO's TypeScript type from its runtime schema; never hand-write a parallel type for an external contract. Keep a boundary schema and its inferred type in the same file when that keeps one contract in one place. | Review.                                                                                                   |
| Split along real responsibilities. No mechanical folder moves, empty wrappers, abstractions made for a line count, or blanket function-size limits.                                                                                    | Review.                                                                                                   |
| Do not move or rename a test file out of its suite's glob. Suites find their files by pattern, so a file outside the pattern silently stops running.                                                                                   | Review. The patterns are in `package.json` and `scripts/qualification/assertion-tests.mjs`.               |
| React views are JSX in `.tsx` files. Declare components at module scope and keep rendering apart from query ownership and transport composition.                                                                                       | Review.                                                                                                   |
| `domain/`, `application/`, `infrastructure/` and `presentation/` directories, with imports pointing inward.                                                                                                                            | Partly enforced: `scripts/check-architecture.mjs` and ESLint. See [the context map](domains/README.md).   |

<a id="command-reference"></a>

## Command reference

What every npm script really runs, needs, locks and writes is in [the command reference](engineering/commands.md).

## Known divergences

- `scripts/report-coordinator-recovery.mjs` writes a fixed date and a paragraph about the adoption of this profile into every report it renders. That text is history, not a statement about the current tree.

## References

- [typescript-eslint shared configurations](https://typescript-eslint.io/users/configs/) and [supported dependency versions](https://typescript-eslint.io/users/dependency-versions/).
- [Prettier with linters](https://prettier.io/docs/integrating-with-linters) and [ignoring files](https://prettier.io/docs/ignore).
