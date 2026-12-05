# Releasing the packages

How the `@pqe-pro` packages reach the public npm registry. Publishing needs the owner's word each time ([AGENTS.md](../../AGENTS.md#boundaries)); this page describes the procedure, not a permission.

## What is published

The eight packages listed in the [README](../../README.md#using-the-packages), all at one version, under the [MIT License](../../LICENSE). Each tarball is laid out by `npm run pack:private` (`scripts/package.mjs`) and contains `dist/`, `README.md` (copied from `packages/README.md`, the page users see on npm; `tests/qualification/package-readme.test.mjs` type-checks its examples), `LICENSE`, `NOTICE.md`, its own `npm-shrinkwrap.json`, `dependency-notices.json` and `sbom.cdx.json`. The workspace root is never published, and its `package.json` may not contain a script whose name mentions publishing or deploying.

## One-time setup

1. An npm account with two-factor authentication, and the `pqe-pro` organization on npmjs.com, so that the `@pqe-pro` scope belongs to it. If the scope is taken, the package names change everywhere (manifests, imports, tests, documentation): an owner decision.
2. A granular access token with read and write rights on the `@pqe-pro` packages, stored as the repository secret `NPM_TOKEN`. The token never goes into a file, a log or a commit.
3. Optionally, required reviewers on the `npm-release` environment in the repository settings, so every real publication waits for an approval.

## A release

1. Raise `version` in all eight `packages/*/package.json` and in the root `package.json` to the same value, together with every exact `@pqe-pro/*` dependency between the packages; refresh the lockfile with `npm install --package-lock-only --ignore-scripts`; add the release to [CHANGELOG.md](../../CHANGELOG.md). Commit on the working branch, let CI pass, and merge to `main` with the owner's word.
2. Run the **Release** workflow (`.github/workflows/release.yml`) from the Actions tab on `main` with `execute` off. It runs the static checks and the fast tests, packs every package and runs `npm publish --dry-run` for each.
3. With the owner's word, run it again with `execute` on. `scripts/publish.mjs` verifies the SHA-256 of every tarball against the pack manifest before publishing any, then publishes in dependency order (`@pqe-pro/core` first, `@pqe-pro/react` last) and skips a version that is already on the registry, so a run that failed half-way can be repeated.
4. Tag the released commit (`v<version>`) and push the tag with the owner's word.

`provenance` attaches an npm provenance statement and works only from a public repository. `tag` sets the npm dist-tag; use something other than `latest` (for example `next`) for a pre-release.

## Locally

`node scripts/publish.mjs` after `npm run pack:private` performs the same dry run on a workstation. `--execute` publishes with the npm login of the shell; prefer the workflow, which publishes from a clean checkout of a commit that passed CI.

A published version can be deprecated but not reused: npm refuses to publish the same name and version twice, and unpublishing is limited. Fix forward with a new version.
