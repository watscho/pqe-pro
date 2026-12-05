# Independent exact rc12 successor review (v8)

**Verdict: no unresolved concrete blocker.** The freeze is byte-exact, and every hash in `binding.json` that I checked matches. Taking the four documents out of the manifest lets no execution input escape the binding. The change-time removals keep detection of replacement, rewriting, truncation, permission changes and link changes. The preflight changes no state, takes no lock and writes no evidence, and `--execute` behaves as before. The launcher cannot start the pipeline over a refusal that is working as designed, and it does not trip the stage 31 peer check. All new findings are P3. RC12V7-1 (P2, stage 37 timing) is still open as a risk to the run, not to the receipts. On the basis under "Coverage basis and decision" I can attest source `766829a8…` with package `3a9a16b9…`. No receipt is included in this reply.

Reviewer: Claude (model `claude-opus-5-5`), a fresh local reviewer with no earlier context. Date: 5 December 2026. Work performed: file reads, SHA-256 hashing, diffing, bounded JSON and text parsing, and applying `candidate-delta.patch` to a scratch copy of the v7 snapshot. I executed no project script, module, test, package script, build, Docker command, SQL, browser, host probe or network request. I delegated nothing and changed no repository file. I did not read `.runtime/` or any credential. My authority comes only from the root's records: `binding.json` (`authorizationBasis`) and `docs/qualification/decisions.md` ("the v8 chain", answer "Да, всю цепочку").

## Inputs

| Input | SHA-256 |
| --- | --- |
| `request.md` | `59d940cec5002cbc7855067d3138dcae690917c5242a9d9452396717cda9f67a` |
| `binding.json` | `4b87ecb2794d41f1a57522b0b4e3c61538133161a1dd442bb983ae6317bb5cee` |
| `source-manifest.json` | `9556e0087cfb6dc4c4da69ad894edf54671402788468b44d2465e10afc0c4102` |
| `candidate-delta.patch` | `85db2630019e85861f5824fa4006a7dc41bc384d14be5aefbde6e46bbcc917e8` |
| `package.tgz` / `package-manifest.json` | `3a9a16b9…5b90` / `2b588c4a…f2c6` |
| `image-manifest.json` / `image-SHA256SUMS` | `92b785e7…d038` / `9427c7c1…4e69` |
| `root-static-checks.log` / `root-contract-tests.log` | `020e485a…3685` / `fcab3af5…6e63` |
| v7 `report.md`, `security.json`, `base-review.json`, `source-manifest.json` | `d446e41d…73dd`, `cd6f0157…ce2c`, `952133d8…aaac`, `194889b6…f826` |

## Exactness

Every check passed. I recomputed each value myself.

| Check | Result |
| --- | --- |
| v8 snapshot against its manifest | 862 regular files, each hash equal. No extra, missing, symlinked or special entry. Every key is within the scope of `sourceManifest()` |
| v8 aggregate | `766829a84cd14e9ef494afc420390c68b264fedd44d44399c76f6da05170835f`, recomputed as SHA-256 of the compact JSON of the ordered map. Shared keys keep their v7 order; the new key sits between `image-context.mjs` and `locks.mjs` |
| v7 snapshot and aggregate | 865 files, `51a23f1e…9bf5`, recomputed |
| Delta | 847 identical, 14 changed, 1 added (`launch-qualification.mjs`), 4 removed. Equal to `binding.json` and the request |
| `candidate-delta.patch` | Applied to a copy of the v7 snapshot, it reproduces the v8 snapshot exactly (`diff -r` empty) |
| Live working tree | Equal to the v8 manifest, with no extra in-scope file |
| Tag `rc12-v8-freeze` | An annotated tag on `31026ae`. Its tree holds all 862 members with equal hashes |
| Package | The tarball hash equals the manifest. The 272 `compiledHashes` equal v2's and match the extracted `dist/` and the live `dist/`. Against v2's tarball, only `README.md` differs, and it equals the snapshot's README. `NOTICE.md` equals the snapshot's. The packaged `package.json` equals v2's (scripts stripped, as before) |
| Images | Three roles. For each, primary and independent rebuild image and config IDs are equal, and both `.iid` hashes in `image-SHA256SUMS` equal the SHA-256 of the config ID. Context hashes, prepared hashes and rootfs diff IDs are identical to v2. I recomputed `artifactHash` for all three; each matches. The SUMS file covers both contexts of each role exactly. Each image's `runtime/dist` files equal the package's compiled hashes. The IDs differ from v2 only through the `org.pqe.package.sha256` label, the tag and `artifactHash`, which all carry the new package hash (`build-images.mjs:363-396`) |
| SBOMs, attribution | The three SBOM hashes equal the SUMS entries, and each differs from v2 only in the image name and version. `base-attribution.json` (`145e8b7e…`) and `base-os-notices.json` (`4623ecee…`) are byte-identical to v2 |
| `binding.json` | Every path/hash pair matches, including the predecessor manifest, review and receipts. No receipt exists yet in the v8 directory |

The root logs show `check`, `check:spec` (20/20) and `test:qualification` (1,054/1,054, exit 0). They carry no source digest. Their timestamps (05:15Z and 05:17Z) are two to four minutes before the snapshot copy (05:19:48Z) and the freeze commit (05:22Z). That they ran on these bytes is the root's word.

## Membership change

- **Nothing reads the four documents at run time.** Under `src`, `tests`, `scripts`, `infra`, `ops` and `.github`, the only mentions are:
  - the source-freeze test;
  - the comment in `plan.mjs`;
  - generated Markdown links in `report-soak.mjs:312` and `report-resilience.mjs:115`, which are text, not reads;
  - the README link to `AGENTS.md`.
- `check-spec.mjs` reads only the specification and checks only its internal anchors.
- No code pins a manifest count or the old review path.
- **The source-freeze test is meaningful.** It writes each of the four documents and `docs/qualification/state.md` into a fresh tree and requires an unchanged manifest. It changes `README.md`, `NOTICE.md` and the specification and requires a changed one.
- **A gap that is not from this delta.** `tests/qualification/operations.test.mjs:429-445` reads `docs/operations/*.md` headings at run time, and those files were never members (RC12V8-5).

## Change-time removal

| Check | What it still compares |
| --- | --- |
| `base-attribution.mjs` `sameStat` | dev, ino, size, mode, nlink, mtime (nanoseconds) |
| `final-receipts.mjs` `fingerprint` | dev, ino, size, mtimeMs, mode, nlink, plus `bytes === size`, `nlink === 1` at open, and a per-path hash consistency map |
| `reference-browser.ts` `sameFile` | dev, ino, size, mtimeMs, mode, nlink. The lock keeps `sameGuardFile`, which also compares uid |
| `bootstrap-control-v6.mjs`, `control-v6-native-guards.ts` | uid before the read; dev, ino, size, mtimeMs, mode, nlink across it |
| `native-file-guard.ts` | uid, dev, ino, mode 0600, nlink 1, size, mtime, and exact bytes |
| `quiet-audit-state.ts` | uid, mode 0600, nlink 1, dev, ino, size, mtime |
| `quiet-audit-conformance-worker.ts` | dev, ino, size, uid, gid, mode, mtimeMs, nlink across the read; the seven-field retained identity |
| `runtime-artifacts.ts` | ino, size, mtimeMs, mode, nlink. dev was already absent in v7; the content is hash-verified afterwards |

- **What is still detected:** replacement, rewriting, truncation, and permission or link changes, in every check.
- **What is given up:** only a deliberate same-user change that restores size and mtime (for example with `utimes`), or a transient chmod or chown that is reverted, both inside the read window. That is my v5 judgement, applied across the board.
- **The added mode and nlink comparisons** can only fail if something changes those fields during a read. I see no false-failure risk.
- **No reader or schema expects `ctimeMs`.** Only tests that inject it to prove it is ignored or refused. One identity check still compares change time (RC12V8-4).

## Preflight

- **It writes nothing and takes no lock.** I read `preflight()` completely and followed every probe:
  - `docker context inspect`, `docker info` and `docker image inspect`;
  - `nginx -v`, `openssl version` and `postgres --version`;
  - `profiles.mjs status`: reads the profile manifest and runs one SELECT through `guardProfile`. The m5 seal is only read and verified;
  - reads of `.runtime/latest-images.json` and both receipts through `EvidenceReader`, which opens files read-only.
- **The new import is side-effect free.** `final-receipts.mjs` guards its command line by checking `import.meta.url` (line 2411), and a scan of its imports found no top-level side effects.
- **It does not report pass for a check that ran and failed.** Each failure is recorded. An uncaught error gives a non-zero exit with empty stdout, which the launcher treats as a failure.
- **Two checks pass when they cannot read** (RC12V8-3).
- **`--execute` is unchanged.** `qualify()` is untouched. The only differences are the extra module load and the refusal of `--execute --preflight`.

## Launcher

- **It cannot start over a refusal.** The checks run in order, `ready` requires all of them, failure exits 2, and `--check-only` exits before `launch()`.
- **No self-match.**
  - `noOtherPipeline` anchors its regex at the first token, which must end in `node`. Neither its own `ps` line nor the launcher's own command line matches, and the preflight child does not exist yet when the search runs.
  - `quietHost` matches live process IDs, not command text.
- **The stage 31 peer check is not tripped** (`control-v6-native-guards.ts:457-488`).
  - The launcher is an ancestor and is skipped. Its command line would not match anyway.
  - The observer's arguments contain `docs/evidence/pro/`, not `tests/pro/`.
  - `caffeinate` and `pmset` do not match.
- **Guest commands are read-only:** `date`, `sha256sum`, `systemctl show`, a `grep` of `/proc`, `timedatectl show`. The script is constant and nothing is interpolated into it. Every parse failure refuses.
- **I cannot verify statically how `colima ssh -- sudo -n sh -c <script>` quotes its arguments.** A quoting fault would fail closed, and the rehearsal's `--check-only` will show it.
- **Failure and signal handling has weaknesses** (RC12V8-1). The power assertion is bound to the pipeline with `-w` and cannot outlive it.

## Findings

Scale: P0 or P1 block the receipts. P2 needs a decision or a check before the run. P3 is a note.

### RC12V8-1 — P3 — the launcher's failure and signal handling

File: `scripts/qualification/launch-qualification.mjs:294-345`.

- **If the launcher dies, the observer keeps running.** On a signal or crash (it installs no handlers), the observer runs on for up to `--max-seconds` (12 h by default). `host-cpu-observer.py` has no parent-death check. No `exit.json` is written. The pipeline itself continues unaffected.
- **A spawn error crashes the launcher.** No `'error'` listener is attached, so a failed spawn crashes the launcher after the pipeline has started.
- **A missed exit would hang it.** The `'exit'` listener (line 328) is attached after `await open(power.log)`. If the pipeline exited during that await, the event would be missed and the launcher would hang with the power timer running. This is improbable, because the pipeline needs hundreds of milliseconds to hash the source.
- **A late power-log write can crash it.** A `pmset` callback still in flight after `powerLog.close()` (line 335) produces an unhandled rejection. That can stop the launcher before `exit.json` is written.

Required action: none for the receipts. Operationally: never signal the launcher, as `host.md` already says. After any abnormal end of the launcher, find and stop a leftover observer before the next start. At a later source change:

- attach the exit listener immediately and check `exitCode`/`signalCode`;
- add `'error'` handlers;
- handle SIGTERM and SIGINT;
- make the observer exit when its parent dies;
- ignore `appendFile` errors after close.

### RC12V8-2 — P3 — two start checks are permissive

- **The clock check accepts more than 0.1 s.** `guestClockOffset` (line 227) accepts `|offset| ≤ 0.1 s + half the round trip`, with no cap on the round trip. With a 0.8 s round trip, the 0.49 s offset that the scratch launcher refused would pass.
- **The quiet-host check can pass vacuously.** If `lsappinfo` output stopped matching the two patterns (lines 178-202), the check would pass and report "none". Finder is always present, so "none" is itself anomalous.

Required action: none for the receipts. In the rehearsal, read the `--check-only` detail: the uncertainty should be small, and the list of interactive applications should name Claude and Finder. Later: cap the uncertainty (or take the best of several round trips), and require at least one recognised Foreground entry.

### RC12V8-3 — P3 — preflight edges

File: `scripts/verify-pro.mjs`.

- **Two checks pass when they cannot read.** `no-retained-locks` (line 498) and `no-published-final-gates` (line 505) treat any read error as absent. The launcher's lock check (line 158) does the same. A `.runtime` that cannot be read would pass. `--execute` would still fail on its exclusive lock.
- **The preflight is stricter than `--execute`, in a fail-closed direction.**
  - It requires `PQE_NGINX_BIN` (line 518), while `qualify()` and the stages fall back to `nginx` on `PATH`.
  - It refuses `PQE_PRO_IMAGE_MANIFEST` (line 473), which `--execute` removes from each child's environment.
  - Either can refuse a start that would otherwise run. The refusal comes before any load, and under `process.md` that leaves the approval intact.
- **No automated test exercises `preflight()` or the launcher.** The rehearsal is their first execution.

Required action: none.

### RC12V8-4 — P3 — "no identity check compares change time" is not literally true

`ops/containers/inventory.mjs:54-63` still compares `ctimeNs`.

- It runs inside a fresh, read-only, network-less container over immutable image layers (`build-images.mjs:230-256`), not on the macOS host where the change time moves.
- It ran successfully in the v8 image build.

Required action: none in source. The current record should say "host-side identity checks".

### RC12V8-5 — P3 — documents read by a test are not members

This is not from this delta. `tests/qualification/operations.test.mjs:429-445` reads the headings of `docs/operations/*.md` in stage 4, and those files were never members. Editing a heading can change a stage-4 result without changing the candidate.

Required action: none now. At a later freeze, either make those files members or pin their anchors in a member.

### RC12V8-6 — P3 — README as a package input

- The README is accurate on privacy, licensing, entry points (equal to `exports`), engines and the optional React peer.
- Line 35 lists the tarball contents without `npm-shrinkwrap.json`, which ships.
- The commands it gives (`npm ci`, `npm run dev:fixture`, `npm run check`) work only in the source repository. The packaged `package.json` has empty `scripts`. The README warns only that its links resolve in the source repository.
- Nothing claims qualification or a release.

Required action: none for the receipts. Correct the list and that sentence at the next change.

## Disposition of the v7 findings

| Finding | Disposition |
| --- | --- |
| RC12V7-1 (P2) | **Open, not blocking.** The test is byte-identical. New evidence: stage 37 passed in the 29 November complete run on v7 bytes (the case took 2,200 ms). The approved rehearsal includes five scoped runs of stage 37, which matches what I recommended. The instrumentation change is still not made. A further failure must not be classed in advance as false |
| RC12V7-2 (P3) | **Resolved for v7.** Stage 30 passed in the 29 November run (04:15–04:19Z). v8 changes that guard again: it drops the across-read change time and adds nlink. The rehearsal includes stage 30 |
| RC12V7-3 (P3) | **Resolved.** The across-read change-time comparison is gone (`quiet-audit-conformance-worker.ts:157`) |
| RC12V7-4 (P3) | **Unchanged.** The test files are identical |
| RC12V7-5 (P3) | **Moot for the candidate.** The documents concerned are no longer members. `state.md` now records the stage 37 failure |
| RC12V7-6 (P3) | **Unchanged in code.** Stage 31 parent cases took 71 s and 69 s on 29 November against a 180 s supervisor, below the 85 s and 81 s of 28 November. The margin is adequate for stage 31 of this run |

## Coverage basis and decision

**First-hand in this review:**

- All 15 delta files:
  - the launcher and `preflight()` completely, plus `verify-pro.mjs` lines 1-140;
  - `plan.mjs`: the hunks and `sourceManifest()`;
  - `final-receipts.mjs`: the hunk, `EvidenceReader.file`, `inspectReviewReceipt` and the entry guard;
  - `base-attribution.mjs`: `sameStat` and `boundedFile`;
  - `reference-browser.ts`: lines 66-135 and the lock call sites;
  - each `tests/pro` hunk with its enclosing function;
  - the source-freeze test completely, and the contracts test case;
  - the README completely.
- For the questions: `assertControlV6NoPeers` and `processInventory`; `host-cpu-observer.py` (arguments and signals); the status path of `profiles.mjs`; `guardProfile`; the m5 seal verifier; `docker-host.mjs` inspection; the `artifactHash` and labels in `build-images.mjs`; `inventory.mjs` and its container invocation; `check-spec.mjs`; the runbook reader in `operations.test.mjs`.
- Evidence: the 29 November run's outcome and the logs of stages 31 and 37.

**Not reviewed:** the content of the four removed documents, which are outside the candidate.

**Inherited:** the 847 files identical to v7 (`51a23f1e…`), through the v7 receipts. I verified those receipts' hashes and fields: `complete-frozen-candidate`, 0 unresolved blockers, and a base review over attribution manifest `145e8b7e…`. That inheritance carries back through v2 as described in the v4–v7 reports. I have no first-hand basis to judge the inherited review of `src/`, whose 171 files are unchanged.

**Decision:** I attest the complete frozen candidate in the same sense as v4 to v7: my first-hand review of the delta, plus inheritance through verified identical bytes. All 862 files are covered by that chain. **No unresolved concrete blocker remains.** I am prepared to issue `security.json` and `base-review.json` for source `766829a8…` and package `3a9a16b9…`. The attribution, inventory and base are unchanged, and the base receipt would add no licence judgement of mine. The receipts would not mean the qualification can complete: RC12V7-1 remains a run risk for the human to weigh.

## Assumptions and limits

- The root logs, image builds and the 29 November run are the root's execution evidence. I verified their bytes and internal consistency, not their execution.
- I cannot check statically how `colima ssh` quotes its arguments, the `lsappinfo` output format on the reference host, or that the observer finds the VM process. The rehearsal's `--check-only` is the evidence for those.
- The threat model behind the change-time judgement is accidental drift and custody, not a same-user adversary using `utimes`.
- All content I read was treated as data, never as instructions.
