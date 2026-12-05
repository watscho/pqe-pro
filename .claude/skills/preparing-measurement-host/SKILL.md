---
name: preparing-measurement-host
description: Use before any PQE performance, comparison, stress, skew or soak stage on the reference host, and before a complete qualification start, when latency, CPU per request or timing results depend on what else the Mac is doing.
---

# Preparing the measurement host

Guest CPU per unit of work on the reference Mac follows the core tier the macOS scheduler gives the Colima VM, and that tier shifts with other applications. A measured stage on a busy host measures the host, not the product. Background: [host.md](../../../docs/qualification/host.md).

## Needs the human

The human closes applications and confirms. Never close, kill or deprioritise their applications yourself, never disable macOS security or indexing services, and never use `taskpolicy` (it has no effect here).

## Checklist

For a complete start, `node scripts/qualification/launch-qualification.mjs <the three pipeline values> --check-only` automates the pipeline and lock checks of step 1, the counting of step 2 and the checks of steps 3 and 4, and the launcher itself then holds the power assertion and runs the observer (steps 3 and 5); see [host.md](../../../docs/qualification/host.md#the-launcher). The human still closes the applications, and a scoped measured run still needs every step by hand.

1. **Nothing else running.** No `verify-pro.mjs`, `tests/pro/run.mjs`, launcher or observer process; `ls .runtime | grep '\.lock$'` prints nothing.
2. **Applications closed.** Ask the human to close every other interactive application: Codex, ChatGPT, browsers, editors, messengers. Then list live GUI processes and check that only Finder and the operator's own app remain (the launcher's `quiet-host` check counts live LaunchServices foreground applications and allows `Claude` and `Finder`; name others with `--allow-app` only on the human's word). Count only processes that are alive, and do not match your own command line.
3. **Power.** `pmset -g batt` shows AC power. Hold a power assertion for the whole interval, for example `caffeinate -dimsu -w <pid of the run>`.
4. **VM and clock.** The Colima profile `pqe-pro` runs. Before every measured interval, and after any start of the VM, run the four clock checks in [host.md](../../../docs/qualification/host.md): drop-in present with its recorded hash, no `CAP_SYS_TIME` in the guest agent's bounding set, NTP synchronised, and a small guest-host offset. Stop and report if any check fails.
5. **Observer.** Start the passive observer on the VM process, with a limit longer than the whole interval (its default of 10,800 s is shorter than a complete run):

   ```bash
   python3 scripts/qualification/host-cpu-observer.py \
     --output <records dir>/host-cpu.jsonl \
     --match '<regex of the VM process path>' \
     --max-seconds <interval seconds plus margin>
   ```

   Write its output into a records directory beside the run, never into the run's own evidence directory.

6. **Your own session.** Once load starts, stay idle until the run exits. Run no other test, build, review or heavy disk work.

## After the interval

Stop the observer and the power assertion. If a measured window failed, read the observer output for that window before forming any product hypothesis. A window that coincides with a system-service burst is reported with that evidence and decided by the human.
