# Independent scoped control CPU diagnostic review

Reviewer: `/root/chromium_independent_reviewer`, the existing single authorized local candidate reviewer. Date: 2026-11-13. Disposition: **no concrete static blocker found in the exact reviewed delta** for one coordinator CPU attribution invocation of the existing rc12 PG17 comparison, conditional on the main owner's separately established positive guard recovery and fresh readiness. This report does not authorize another invocation or certify runtime behavior, a CPU repair, the final candidate, or PRO completion.

## Exact scope and identity

Reviewed binding: `964c341fce5855eba14a6ad474007454dff9d9e8c568f31287d0b5542d7b5c1d`. Source-manifest file: `71cfb8722ee2b4abb11be2b3d1ba9a12145d36a42bfc4b22c8776a543f31645b`. Independently reproduced the complete source inventory digest `878bf402ff89e3013eb8fc6eb4469002e8dffba93232c6658f88153f0f40b805` from its exact file map. Verified all 863 live source hashes, the 12 immutable changed copies, and the 851 unchanged files against the previous exact snapshot.

Inherited coverage is limited to byte-identical files from `rc12-final-review-v2`, source `e1256d7a70cb725a14b1b30353fc4b6502d4c8b316a077fa214d2089c3273b1c`. Verified that snapshot's manifest `d2f822f899dcda508c83111eff0c09b4355eaa61ba700ea518ae84f5fdbcd997` and existing report/security/base receipt hashes `768a07378b4d0ed389fc990807b64f183cce5d2af5b617abc761fc13659eb019`, `157442d83a350781bcc8f9a11274d700f2f25d58de9bfa0a8ef252f21e020e64`, and `b036687893e658cd26027cea285222be6a038a5ddb23d556590595ac5b7d6818`. This review creates no successor security/base receipts and performs no new package/image qualification.

The changed-file bindings are:

| Path | SHA-256 |
| --- | --- |
| `scripts/qualification/final-receipts.mjs` | `e911c29266616996a64b8848837d1957b104c579e9f9ed86cfecfc4ab8d9f97f` |
| `tests/pro-performance-worker-cpu.test.ts` | `178a8879798810c2c517402d8db56697cc9ab4ebdd883f16f7af63f33a73ed76` |
| `tests/pro-runtime-profiling.test.ts` | `e4ac67fad68fdfa590aeb69d4a83e352ecf2b1fd4b6074cccb297de19ea631e9` |
| `tests/pro/application-control.ts` | `311323a3e1296ecf3b5a45157ad3ecee35e7d3775493af0e7722754f4e1d322c` |
| `tests/pro/application-fixture.ts` | `dd07234e1524cced8d13ade058ce319f460cc5a4c246bd344acdf8785e191e4e` |
| `tests/pro/control-fixture.ts` | `bea66a207b5e2030417cd5c69329fab26b20d09a98bf76648a116562f7887e92` |
| `tests/pro/performance/run.ts` | `93e2b09811f5336c73cd47f94bd2e73010a134a54fba6e07a4280cb59fb07045` |
| `tests/pro/performance/worker-cpu-collector.mjs` | `cfc8ba8e67e356bb451966864f88239a20abf8f076ef81b47680aff57325aba2` |
| `tests/pro/performance/worker-cpu-profile.ts` | `2dccf501481cd9d909667dadd0cb980b15f78229c4606474485adaa6830d699a` |
| `tests/pro/runtime-profiling.ts` | `ac346659c77ea85e4ab5a65820e31a0b2d751ea65be48f3cb35b44ef23e107dc` |
| `tests/qualification/final-receipts.test.mjs` | `4ac3c4a42f97ea32f60d7746bd41a85881ecef42f4c536975e5376e604268728` |
| `tests/qualification/worker-cpu-retention.test.mjs` | `00cd9fad4098d38bf6ca1b1c251bf55fc7f59c1c49c76a5cf6253ef51a1622cd` |

## Static conclusions

- `tests/pro/runtime-profiling.ts:18` accepts only the exact string `1`, comparison mode, PG17 and `candidate-20261112-m5-rc12`; absence leaves the path disabled. `run.ts:493` rejects incompatible profilers. The new option reaches only the compiled production coordinator through `application-fixture.ts:92`, `application-control.ts:50` and `control-fixture.ts:89`. It does not enable another witness, worker profiling or an alternate V8 experiment.
- `control-fixture.ts:154` retains the existing owned container identity, immutable image, 192 MiB/one-CPU limits, read-only root, dropped capabilities and two loopback application/metrics port publications. The only added runtime argument is the container-local inspector. `worker-cpu-profile.ts:82` checks exact runtime/container/generation/artifact/image/role, arguments, running state and resource/port shape for every capture; an inspector port publication is rejected. `worker-cpu-collector.mjs:355` additionally checks PID 1 arguments, UID, process birth across discovery and the fixed entrypoint/loopback endpoint.
- `run.ts:1343` starts at most one capture for each original measured window, with an 18-capture ceiling and a 60-second window assertion. The unchanged `model.ts:68` supplies the original 120-second warmup and 18 rotated B/C/D windows at 30 queries/second. Original request, sampling, cleanup, resource and acceptance limits remain in force. The 1.1 CPU comparison and each completed-triplet checkpoint remain at `model.ts:430` and `run.ts:1387`; no repeat-until-pass path was added.
- The shared collector remains restricted to the five `Profiler.*` methods (`worker-cpu-collector.mjs:7`), 5 ms sampling, a 90-second control capture, bounded replies/output and the existing 110-second collector lifetime. The role-specific control output cannot be substituted with worker output or a capture that exhausted its lifetime (`worker-cpu-profile.ts:396`). The original semantic profile is emitted before validation/disable and the parent retains, fsyncs and validates it after child closure (`worker-cpu-collector.mjs:267`, `worker-cpu-profile.ts:347`). Oversized or invalid captures fail; they do not extend workload bounds.
- The profile owner is stored before its readiness checkpoint. A checkpoint/window failure reaches the outer `finally`, which joins profile completion before fixture teardown (`run.ts:1364`, `:1582`). In-window observer completion/failure feeds the existing first-failure variable and stops further offers (`:1033`, `offering.ts:19`); accepted attempts and sampling remain joined (`run.ts:1161`). Failed-window observation preserves an already-recorded primary failure (`:1214`); subsequent profile cleanup failure is an additional violation, not a success or evidence erasure. A failed normal profile finish prevents another window. The shared worker path retains its default role, permitted durations, commands and framing.
- Instrumentation is frozen explicitly as diagnostic-only before fixture startup (`run.ts:551`, `:594`), changes successful result/report status to `diagnostic_passed` (`:1704`, `:1751`), and is independently excluded by `final-receipts.mjs:1043`, including when a result falsely claims `passed`. Existing exact input, artifact, browser, journal and ordinary performance checks remain after that exclusion.

## Evidence and limits

The supplied contract log hash `9b6c019609799fc1753c7ccf94710e3216f211c116d86bda1eae5f807eda7e95` was independently verified; its terminal counts are 60 passed, zero failed/skipped/cancelled. Reviewed the changed target/role/scope, retention, transport and final-collector negative cases. Formatting, lint and four-program TypeScript success are owner-supplied static results. The reviewer executed no tests, project modules, builds, browser, Docker, SQL, process/host probes or network operations.

The retained analysis (`cpu-comparison-analysis.md`, SHA-256 `ef4e58da8a1e599215a55c902287df080f0e9b429187b9a58ee8305ea2aa8f9d`) and original failed run remain historical evidence. This review does not overturn the recorded 1.128158 C/B failure or establish its cause.

The profiler starts before `window()` performs its initial quiescence and finishes after window finalization. Attribution must use the retained window/profile boundaries; the whole profile is not exactly the offered-load interval or the unchanged process-CPU acceptance quantity. The collector shares the coordinator cgroup, and profiling itself can change runtime cost. Sampled GC/compiler states do not prove total GC duration or reproduce the uninstrumented failure causally. A cap/failure can leave useful partial evidence but cannot qualify the comparison.

The 18-capture ceiling is per invocation; enforcing the single approved invocation and separately recovering the retained guard remain main-owner custody obligations. The review assumes the existing exclusive owner and unchanged exact runtime/artifact inputs; it supplies no fresh physical readiness or guard-recovery proof. No target, debt, historical evidence, acceptance threshold, consumed witness allowance, or final qualification requirement is changed.
