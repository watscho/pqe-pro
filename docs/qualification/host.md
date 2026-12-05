# Reference host and measurement host condition

The PRO qualification runs on one pinned machine, and its timing results are valid only while that machine does nothing else. This page describes the pins the code enforces, the measurement host condition that only people enforce, the observer that records what the host did, and the machine state that exists nowhere in the repository. Read it before a measured stage, before a complete start, and first of all when a timing, latency or CPU result fails. The procedure is the [preparing-measurement-host](../../.claude/skills/preparing-measurement-host/SKILL.md) skill.

Unlike the other reference pages, this one records facts about one physical machine. Each such fact carries the date it was observed; check it again before relying on it.

## The reference host

The host is an Apple-silicon Mac. The databases of the active stand and the product processes under test run as containers in one Linux virtual machine managed by Colima (profile `pqe-pro`). The load generator, the reference browser, the Nginx proxy and the native PostgreSQL cluster of the legacy lab run on macOS itself. Sets and stands are described in [stands.md](stands.md).

`parseReferenceDockerHost()` in `scripts/qualification/docker-host.mjs` enforces these pins whenever `PQE_PRO_QUALIFICATION_SET` names the set in `m5QualificationSet`. It runs through `inspectReferenceDockerHost()` at the start of the pipeline, of every `tests/pro/run.mjs` suite and of every `tests/pro/profiles.mjs` command, and fails with `M5_DOCKER_REFERENCE_HOST_MISMATCH`. For any other set it requires a Docker Desktop daemon instead (`QUALIFICATION_DOCKER_HOST_MATRIX`), which is the older host. `tests/qualification/m5-reference-host.test.mjs` covers the pins.

| Property               | Required value                                                       |
| ---------------------- | -------------------------------------------------------------------- |
| Host platform          | macOS on ARM64                                                       |
| Docker endpoint        | the Unix socket of the Colima profile, `m5DockerTarget.endpoint`     |
| Docker context         | `colima-pqe-pro`                                                     |
| Daemon identifier      | `m5DockerTarget.runtimeId`                                           |
| Daemon name            | `colima-pqe-pro`                                                     |
| Guest operating system | Ubuntu 24.04.4 LTS, `aarch64`                                        |
| Guest processors       | 8                                                                    |
| Guest memory           | exactly 8,306,868,224 bytes, or within 65,536 bytes of 8,308,129,792 |
| Docker server          | 29.2.1                                                               |
| Storage driver, root   | `overlayfs`, `/var/lib/docker`                                       |

Two memory values are accepted because the memory the daemon reports changed when the host was upgraded from macOS 26.7.2 to 27.2.1 in November 2026. The exact value is the one reported under the earlier release, which an image manifest of the active candidate still records; the band is centred on the value reported under 27.2.1.

Related pins live elsewhere in the code:

| Pin                                      | Where                                                                                                                    |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Node 24.13 or a later 24.x on the host   | `qualify()` in `scripts/verify-pro.mjs`; `.nvmrc` names 24.13.0                                                          |
| At least 15 GiB free before a run        | `scripts/verify-pro.mjs`, `tests/pro/performance/run.ts`                                                                 |
| Reference browser (patched Chromium)     | `scripts/qualification/reference-browser-contract.ts`                                                                    |
| Two PostgreSQL images, by digest         | `scripts/verify-pro.mjs`                                                                                                 |
| Node base image of the production images | `referenceNodeImageId` in `scripts/qualification/image-context.mjs`, checked by `scripts/qualification/build-images.mjs` |
| Prometheus image                         | `scripts/qualification/observability.mjs`                                                                                |
| Native PostgreSQL 17.6 binaries          | `nativeVersion` in `src/catalog/infrastructure/local-postgres-target.ts`, checked by `scripts/postgres.mjs`              |
| A declarative copy of these pins         | `ops/ci/runner-contract.json`; only `tests/qualification/profile-sets.test.mjs` reads it, to compare it with the code    |

The qualification scripts issue their Docker commands through `executeQualificationFile()` and `qualificationDockerArguments()`, which add the pinned `--host` or `--context` explicitly and never rely on the current Docker context. The twelve Docker and BuildKit variables listed in `ambientOverrides` (among them `DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_CONFIG`, `BUILDX_BUILDER` and `BUILDKIT_HOST`) are refused by presence with `QUALIFICATION_AMBIENT_DOCKER_OVERRIDE`. In this checkout a Docker command issued through these helpers without the set variable fails with `M5_DOCKER_EXPLICIT_TARGET_REQUIRED`. Both the socket path and the checkout path are written into `docker-host.mjs`, so the pins bind the qualification to this user account and this directory.

Changing any pin is a human decision ("Definitions" in [process.md](process.md#what-always-needs-a-named-human-answer)).

## Measurement host condition

### Why it exists

Two recorded measurements on this host, both from 28 November 2026 under macOS 27.2.1, are the basis.

The [host-tier observation](../evidence/pro/2026-11-28T05-06-45.632Z-performance-pg17-comparison/host-tier-observation.md) ran one PG17 comparison with the observer attached while ordinary desktop applications were open. The same variant doing identical work cost up to 1.6 times more engine CPU in one window than in another. The virtual machine executed almost the same number of instructions per second throughout (largest over smallest at most 1.10), but it needed more cycles per instruction and spent a smaller share of its cycles on the upper core tier. Both moved with the CPU use of other host applications (correlation with the upper-tier share −0.94), chiefly a desktop coding assistant using up to 1.4 cores. Guest processes report CPU time, not work: when the host scheduler gives the virtual machine slower cores, every guest process is charged more time for the same instructions. The comparison gate compares windows that are minutes apart, so one burst of host activity moves a ratio by several percent to tens of percent, in either direction.

The [quiet-host comparisons](../evidence/pro/2026-11-12T18-12-14.000Z-m5-host-readiness/quiet-host-comparisons.md) repeated the PG17 and PG18 comparisons with the other applications closed. Same-variant variation fell from 1.54–1.63 to 1.05–1.13, the lowest upper-tier share rose from 0.75 to 0.90 and 0.95, and the largest engine CPU ratio of C to B was 1.02 and 1.01 against a limit of 1.1. What remained were bursts of 0.2 to 1.0 cores from macOS security and indexing services. The two larger ones fell into baseline windows and lowered a ratio; the same burst in a C window would have raised it to about 1.07 and 1.13. One system-service burst can therefore still fail one comparison set. A synthetic check in the same record showed that raising the scheduling tier of the virtual machine process with `taskpolicy` changes nothing, and that core placement depends on total host activity in a way that is not monotonic.

### The condition

It applies to every performance and soak interval: stages 60 to 67 of [the pipeline](pipeline.md#stages) and any scoped run of a performance suite. In a complete run the pipeline cannot pause before stage 60, so it holds from the start of the run.

1. Every other interactive application is closed: coding assistants and chat applications, browsers, editors, messengers. The human closes them; the operator never closes or kills an application.
2. The machine is on AC power and a power assertion is held for the whole interval.
3. Nobody interacts with the host.
4. The operator's own agent session is idle and wakes only when the run exits.
5. No other test, build, package or image work, review or heavy disk activity runs.
6. [The observer](#the-observer) is attached to the virtual machine process for the whole interval, and its output is stored beside the run.

Before every measured interval the operator also checks the [virtual machine clock](#virtual-machine-clock) policy and the guest clock. That check comes from the clock repair, not from the host-tier measurements, but it guards the same intervals.

Two things are deliberately not done. The scheduling tier of the virtual machine is not promoted, because the measurement showed no effect. macOS security and indexing services are never disabled to quiet the host.

A measured window that coincides with a recorded system-service burst is reported with the observer output for that window, and the human decides how it is classified. The operator does not classify it.

## Measure the host before tuning the product

A timing, latency or CPU failure on this host is a question about the environment first. A product or database setting changes only when a measurement points at it ([process.md](process.md#when-a-run-fails)).

1. Read `host-memory-readiness.json` in the evidence directory of the failing suite. The runner waits for free memory and quiet paging before every suite and records what it saw.
2. Find the failing window in the suite's records and take the observer lines for the same wall-clock interval.
3. For the virtual machine process, take the differences of `instructions`, `cycles` and `pcycles` over the window. Cycles per instruction and the upper-tier share (`pcycles / cycles`) describe what the scheduler gave the guest. Compare them with a passing window of the same variant.
4. From the `hostCpuSeconds` snapshots, take the CPU used by every other host process over the window.
5. If the instruction count per unit of work is unchanged while cycles per instruction rose, the upper-tier share fell or other host CPU rose, the host explains the result: report it with these figures. Only if the instruction count itself rose is there a product question.

No script in the repository performs steps 2 to 5; they are done by hand from the observer output. If no observer was attached, the question cannot be answered for that run, and repeating the run is a new decision.

## The observer

`scripts/qualification/host-cpu-observer.py` is a passive recorder for macOS that needs no privileges. It reads counters only: it sends no signal, changes no priority and opens no project, Docker, database or browser file.

| Argument        | Default  | Meaning                                                                                                               |
| --------------- | -------- | --------------------------------------------------------------------------------------------------------------------- |
| `--output`      | required | File to write, one JSON object per line. It must not exist yet.                                                       |
| `--match`       | required | Regular expression on the command path of the processes to track; repeatable. Only processes of the same user match.  |
| `--interval`    | 1.0      | Seconds between records.                                                                                              |
| `--ps-every`    | 5        | Every this many intervals, refresh the tracked processes and record the cumulative CPU seconds of all host processes. |
| `--max-seconds` | 10800    | Stop after this long.                                                                                                 |

A typical invocation, with the output beside the run as the condition requires:

```sh
python3 scripts/qualification/host-cpu-observer.py \
  --output <operator records directory>/host-cpu-observer.jsonl \
  --match 'com\.apple\.Virtualization\.VirtualMachine' \
  --max-seconds <seconds longer than the whole run>
```

The default duration of three hours covers one soak with its warmup. It is shorter than a complete run, so a complete run needs an explicit `--max-seconds` larger than the whole run. The observer also stops on SIGTERM or SIGINT. However it stops, it writes a final `observer_stop` line with the number of ticks.

The first line is an `observer_start` record; each following `tick` line holds, for each tracked process, cumulative counters from `proc_pid_rusage`: user and system CPU time, instructions and cycles, the same counters for the upper core tier (`user_ptime`, `system_ptime`, `pinstructions`, `pcycles`), runnable time, CPU time per quality-of-service class and energy. Time fields are in Mach ticks; the start record carries the timebase to convert them. Every `--ps-every` ticks the line also carries `hostCpuSeconds`, the cumulative CPU seconds of every host process with at least one second, from `ps`. In the recorded observation the tracked process was `com.apple.Virtualization.VirtualMachine`.

No runner starts the observer or checks that it is running.

## Environment

Rules for each variable are in [pipeline.md](pipeline.md#invocation). These are the values on the current host.

| Item                        | Value on this host                                                                                                                                                                                                                               | Observed                                  |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| macOS                       | 27.2.1 (build 26B131)                                                                                                                                                                                                                            | 5 December 2026                           |
| Default `node` of the shell | v18.1.0 from nvm, which cannot run the project                                                                                                                                                                                                   | 5 December 2026                           |
| Node for the project        | 24.13.0 with npm 11.6.2 at `~/.nvm/versions/node/v24.13.0/bin`; put it first on `PATH`                                                                                                                                                           | 5 December 2026                           |
| `PQE_PRO_QUALIFICATION_SET` | `candidate-20261112-m5-rc12`, the value of `m5QualificationSet`; [state.md](state.md) is the authority                                                                                                                                           | 5 December 2026                           |
| `PQE_PG_BIN`                | the absolute path of `.runtime/tools/postgresql-17.6/bin` in the checkout                                                                                                                                                                        | operator records of 28 November 2026      |
| `PQE_NGINX_BIN`             | the project's Nginx 1.29.8 binary under `.runtime/tools`; no `nginx` is on `PATH`                                                                                                                                                                | records of 28 November; `PATH` 5 December |
| `PQE_PRO_IMAGE_MANIFEST`    | for scoped `release-*` runs only: the `manifest` path in `.runtime/latest-images.json`                                                                                                                                                           | code                                      |
| Docker and Colima clients   | `/opt/homebrew/bin/docker`, `/opt/homebrew/bin/colima`                                                                                                                                                                                           | 5 December 2026                           |
| `openssl`, `python3`        | `/usr/bin/openssl` (LibreSSL 3.3.6; the preflight only runs `openssl version`), `/usr/bin/python3` (3.9.6, which runs the observer)                                                                                                              | 5 December 2026                           |
| Colima profile `pqe-pro`    | not running: no virtual machine process and no Docker socket. It does not start by itself after a reboot; the operators started it with `colima start --profile pqe-pro` and then brought the three profiles up with `tests/pro/profiles.mjs up` | 5 December; records of 28 November        |

## Virtual machine clock

A failed comparison was traced to backward steps of the guest's realtime clock. The repair removes one capability, `CAP_SYS_TIME`, from the Lima guest agent inside the virtual machine, so that the agent can no longer set the guest clock, and keeps NTP as the only clock owner. It is a drop-in configuration file for the guest agent's service, named `90-pqe-rc12-clock-owner.conf`. The [clock repair report](../evidence/pro/2026-11-12T20-24-03.922Z-performance-pg17-comparison/clock-repair-report.md) is its record.

This policy exists only as state of the virtual machine. No file in the repository creates it and no code checks it. Check it after every start of the virtual machine, and before every measured interval:

1. The drop-in is present and its SHA-256 is `c17cf29e679e832ec9e7f522aa7e6f97e1e15e29094791bbdbbf9d4cf56af7a9`.
2. The running guest agent has no `CAP_SYS_TIME` in its capability bounding set (recorded value `000001fffdffffff`).
3. The guest reports its clock as synchronized by NTP.
4. The offset between guest and host clocks is small. The operators' launcher refused a start at 0.49 seconds; accepted starts measured between 0.004 and 0.033 seconds.

The repository has no command for these checks; the report above holds the ones that were used. If the virtual machine is ever recreated, the policy is gone and applying it again is a recorded step for the human to approve.

## Preconditions no code enforces

The code enforces the pins above, the free-space floor, the refused environment variables and, before every runner suite, host memory readiness. Everything below is convention, and a run that violates it still produces records that look valid:

- every part of the measurement host condition: closed applications, AC power, the power assertion, no interaction, the idle agent, no parallel work;
- the observer: that it is attached, that it tracks the right process, that it lasts for the whole run, that its output is kept;
- the virtual machine clock policy and the guest clock offset;
- the macOS release, which is not pinned (an upgrade has already changed the reported guest memory once);
- the version of the Nginx binary;
- that the host's wall clock does not step back during a run (detected only by the collector at stage 69, see [pipeline.md](pipeline.md#failure-semantics));
- that nobody edits a frozen source member or opens the verification directory in Finder during a run (the pipeline detects the first only at the next stage boundary).

Enforcing the host condition in the performance runner is an open proposal in [process.md](process.md#open-proposals).

## What the operators' launcher did

The complete starts of November 2026 were made through a launcher script that was never part of the repository. It lived in a scratch directory, was lost in a host reboot and was written again. This is what it did, from the operator records:

1. Measured the guest-to-host clock offset and refused to start above its limit (`GUEST_CLOCK_NOT_READY`).
2. Refused to start on a host that was not quiet (`HOST_NOT_QUIET`): only Finder and the operator's own application were accepted as running applications, and only live processes were counted.
3. Checked AC power, held a power assertion for the run and logged power changes.
4. Started the observer on the virtual machine process with a `--max-seconds` that covered the whole run.
5. Started `scripts/verify-pro.mjs --execute` with the environment above, detached from the operator's session, and recorded its exit code.
6. Wrote its own log, the observer output and the power log into a `full-qualification-<UTC>` directory beside the operator workplan, outside the verification directory.

Two of its refusals were false: one clock measurement included the time of extra remote calls, and one quiet-host check matched the text of the launcher's own command. Both ended before the pipeline started. Whoever rebuilds the launcher measures the offset in one round trip and matches live processes, not command text. Keeping it under `scripts/qualification/` is an open proposal in [process.md](process.md#open-proposals).
