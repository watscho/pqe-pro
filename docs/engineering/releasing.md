# Releasing the packages

How the `@pqe-pro` packages reach the public npm registry. Publishing needs the owner's word each time ([AGENTS.md](../../AGENTS.md#boundaries)); this page describes the procedure, not a permission.

## What is published

The packages listed in the [README](../../README.md#packages), all at one version, under the [MIT License](../../LICENSE). Each package's npm page links to the [GitHub repository](https://github.com/watscho/pqe-pro), and its registry metadata identifies its source directory and issue tracker.

Each tarball is laid out by `npm run pack:private` (`scripts/package.mjs`) and contains `dist/`, `README.md` (copied from `packages/README.md`, the page users see on npm; `tests/qualification/package-readme.test.mjs` type-checks its examples), `LICENSE`, `NOTICE.md`, `dependency-notices.json` and `sbom.cdx.json`. The last two name the third-party versions that the release was tested with; the application's own lockfile decides what it installs. A tarball must not contain `npm-shrinkwrap.json`, because npm would then leave the sibling packages out ([ADR 014](../adr/014-one-copy-of-zod.md)). The workspace root is never published, and its `package.json` may not contain a script whose name mentions publishing or deploying.

## One-time setup

1. Sign in to npm with an account that can manage the [`pqe-pro` packages](https://www.npmjs.com/settings/pqe-pro/packages) and complete npm's two-factor authentication.
2. In GitHub, restrict the [`npm-release` environment](https://github.com/watscho/pqe-pro/settings/environments) to the `main` branch. The environment name is part of the publishing identity.
3. On each package's npm page, open **Settings → Trusted publishing** and add **GitHub Actions**. Set **Organization or user** to `watscho`, **Repository** to `pqe-pro`, **Workflow filename** to `release.yml` and **Environment** to `npm-release`. Allow `npm publish` for the manual release workflow. The packages use the publish command's `--tag` option and do not need separate `npm dist-tag` permission.
4. Set up the npm entries when an approved release is ready. npm expires each new entry if its first successful publication does not occur within two days. The first publish also binds the entry to the immutable GitHub repository identity. See [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/#trusted-publisher-configuration-expiry).

The workflow uses the npm CLI bundled with the pinned Node toolchain, which meets npm's Trusted Publishing minimum of npm 11.5.1 and Node 22.14. The workflow obtains short-lived credentials through GitHub Actions OIDC. There is no `NPM_TOKEN` setup step.

For a new package, npm requires a registry entry before a maintainer can configure its Trusted Publisher. With the owner's approval, use [npm staged publishing](https://docs.npmjs.com/staged-publishing/) to submit a metadata-only draft at a registration version such as `0.0.0-registration.0`. npm creates a public `0.0.0-stage` placeholder. Leave the registration draft unapproved. npm reserves staged version numbers, so the draft must use a different version from the first release. Verify ownership and configure Trusted Publishing before the first real publication through Release. With npm 11.15 or later, `npm stage publish` submits the draft and `npm trust github` sets the publisher. The placeholder of 0.9.0 took about five minutes to appear, and a link for the sign-in or the second factor is valid for about as long.

## A release

1. Raise `version` in all `packages/*/package.json` and in the root `package.json` to the same value, together with every exact `@pqe-pro/*` dependency between the packages; refresh the lockfile with `npm install --package-lock-only --ignore-scripts`; add the release to [CHANGELOG.md](../../CHANGELOG.md). Commit on the working branch, let CI pass, and merge to `main` with the owner's word.
2. Run the **Release** workflow (`.github/workflows/release.yml`) from the Actions tab on `main` with `execute` off. It runs the static checks and the fast tests, packs every package and runs `npm publish --dry-run` for each.
3. With the owner's word, run it again with `execute` on. `scripts/publish.mjs` verifies the SHA-256 of every tarball against the pack manifest before publishing any, then publishes in dependency order (`@pqe-pro/core` first) and skips a version that is already on the registry, so a run that failed half-way can be repeated.
4. Update the root README and package guides for any newly published packages. Verify the npm links and installation examples, and replace the published version in [the current state](../qualification/state.md).
5. Tag the released commit (`v<version>`) and push the tag with the owner's word.

Trusted Publishing automatically attaches provenance when GitHub Actions publishes these public packages from the public repository. After an approved first publish, check the new version's provenance on each npm page and confirm it names the repository, workflow and release commit. The dry run checks the pack and publish command but cannot activate npm's trust relationship. `tag` sets the npm dist-tag; use `next` for a pre-release.

## Locally

`node scripts/publish.mjs` after `npm run pack:private` performs the same dry run on a workstation. `--execute` publishes with the npm login of the shell; prefer the workflow, which publishes from a clean checkout of a commit that passed CI.

A published version can be deprecated but not reused: npm refuses to publish the same name and version twice, and unpublishing is limited. Fix forward with a new version.
