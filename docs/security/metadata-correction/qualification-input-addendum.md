# Qualification input binding addendum

Date: 27 October 2026, Asia/Tbilisi. This narrow static/pure-test addendum covers the subsequently supplied qualification-input delta. It does not modify or reopen any sealed scan, change a prior result, approve future images or pass PRO-25 automatically.

## Source freeze correction

The captured `scripts/qualification/plan.mjs` now includes `.prettierignore`, `.editorconfig`, `.npmrc`, `.nvmrc` and `playwright.config.ts` in the maintained root-input matcher. These files use the existing regular-file traversal and byte digest; symlinks still reject. Existing package/lock/type/lint/AGENTS and maintained-directory bindings remain. No additional source/artifact exclusion was introduced: only the previously declared generated dependency and exact Finder metadata non-input rules remain.

The captured source-freeze test adds each of the five root inputs, asserts a changed digest, removes it and asserts restoration to the baseline. The same test preserves source-code and hidden guard drift checks; the artifact test still proves code and `.dockerignore` mutations are detected.

From `.runtime/security-metadata-correction/qualification-input-addendum/source`:

```sh
node --test --test-concurrency=1 tests/qualification/source-freeze.test.mjs
```

Both tests passed, zero failed/skipped, duration 143.200 ms. Exact reviewed bytes are recorded in [qualification-input hashes](qualification-input-hashes.json). These are isolated filesystem fixtures; no native/Docker/database/network/build/pack/full-check command or shared-source edit occurred.

## Formatter scope observation

The three dated generated security directories are explicitly excluded from bulk Prettier. This protects sealed byte/hash evidence and does not exclude runtime or qualification source. However, the statement that all maintained handoffs remain checked has one concrete exception:

| File                                           | Actual Prettier ignore result |
| ---------------------------------------------- | ----------------------------- |
| `docs/security/handoff.md`                     | Checked                       |
| `docs/security/integrated-checkpoint.md`       | Checked                       |
| `docs/security/metadata-correction/handoff.md` | Ignored                       |

These results were obtained from the installed Prettier `getFileInfo` API with the captured `.prettierignore`, not inferred from successful broad check output. The directory rule also excludes this maintained addendum; it was explicitly formatted with an empty ignore file.

This is a documentation/quality-policy mismatch, not an established security vulnerability. The parent owns any root-rule correction: preserve exact sealed/generated exclusions while explicitly including maintained handoffs/addenda, or document the intentional exception. Do not format or regenerate sealed files to make the global check pass. Any `.prettierignore` correction now changes the qualified source digest and requires an explicit new freeze.

## Binding boundary

This addendum covers only the captured input/configuration delta. No production module or package-byte change is inferred from the parent statement alone. The previous metadata-correction conclusion remains bound to its recorded source/package/image hashes; final attribution-supplemented images and later root-input changes require their own explicit revalidation. Historical failed checksums remain failed evidence.

Only this new addendum, its hash manifest and `.runtime/security-metadata-correction/qualification-input-addendum/` were written. Editing has stopped at this checkpoint.
