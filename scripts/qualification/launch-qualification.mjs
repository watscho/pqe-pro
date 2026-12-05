/**
 * Starts one complete qualification on the reference host under the measurement host condition.
 *
 * Before anything starts it refuses: another pipeline, a retained lock, battery power, a host that
 * is not quiet, a guest clock that is off or whose ownership policy is missing, and a failing
 * `verify-pro --preflight`. Then it starts `scripts/verify-pro.mjs --execute`, holds a power
 * assertion bound to the pipeline, runs the passive host observer for the whole run, logs power
 * every minute, and writes everything into its own records directory outside the verification
 * directory. It exits with the pipeline's exit code. Run it detached, for example with nohup.
 *
 * Usage: node scripts/qualification/launch-qualification.mjs --profile release
 *   --node-base node@sha256:<digest> --source-sha256 <hash> [--allow-app <name>]...
 *   [--max-seconds <seconds>] [--check-only]
 */
import { execFile, spawn } from "node:child_process";
import { mkdir, open, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const colimaProfile = "pqe-pro";
const clockDropIn = "/etc/systemd/system/lima-guestagent.service.d/90-pqe-rc12-clock-owner.conf";
const clockDropInSha256 = "c17cf29e679e832ec9e7f522aa7e6f97e1e15e29094791bbdbbf9d4cf56af7a9";
const capSysTime = 1n << 25n;
const clockOffsetLimitSeconds = 0.1;
const observerMatch = "com\\.apple\\.Virtualization\\.VirtualMachine";
const defaultMaxSeconds = 12 * 60 * 60;
const defaultAllowedApps = ["Claude", "Finder"];

const options = parseArguments(process.argv.slice(2));
const checks = [];

await check("no-other-pipeline", noOtherPipeline);
await check("no-retained-locks", noRetainedLocks);
await check("ac-power", acPower);
await check("quiet-host", () => quietHost(options.allowedApps));
await check("guest-clock-offset", guestClockOffset);
await check("guest-clock-policy", guestClockPolicy);
await check("pipeline-preflight", pipelinePreflight);

const ready = checks.every((entry) => entry.passed);

process.stdout.write(`${JSON.stringify({ ready, checks }, null, 2)}\n`);

if (!ready) {
  process.exit(2);
}

if (options.checkOnly) {
  process.exit(0);
}

process.exitCode = await launch();

function parseArguments(input) {
  const parsed = {
    pipeline: [],
    allowedApps: [...defaultAllowedApps],
    maxSeconds: defaultMaxSeconds,
    checkOnly: false,
  };

  for (let index = 0; index < input.length; index += 1) {
    const name = input[index];
    const value = input[index + 1];

    if (name === "--check-only") {
      parsed.checkOnly = true;
      continue;
    }

    if (value === undefined) {
      throw new Error(`LAUNCHER_ARGUMENT_VALUE_REQUIRED: ${name}`);
    }

    if (["--profile", "--node-base", "--source-sha256"].includes(name)) {
      parsed.pipeline.push(name, value);
    } else if (name === "--allow-app") {
      parsed.allowedApps.push(value);
    } else if (name === "--max-seconds") {
      parsed.maxSeconds = Number(value);
    } else {
      throw new Error(`LAUNCHER_UNKNOWN_ARGUMENT: ${name}`);
    }

    index += 1;
  }

  if (parsed.pipeline.length !== 6) {
    throw new Error(
      "LAUNCHER_PIPELINE_ARGUMENTS_REQUIRED: --profile, --node-base, --source-sha256",
    );
  }

  if (!Number.isFinite(parsed.maxSeconds) || parsed.maxSeconds < 9 * 60 * 60) {
    throw new Error("LAUNCHER_MAX_SECONDS_TOO_SHORT: the observer must cover a whole run");
  }

  return parsed;
}

async function check(id, probe) {
  try {
    const detail = await probe();
    checks.push({ id, passed: true, detail: detail ?? "ok" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const stderr =
      typeof error?.stderr === "string"
        ? (error.stderr
            .trim()
            .split("\n")
            .findLast((line) => /Error|[A-Z][A-Z0-9_]{5,}/u.test(line)) ??
          error.stderr.trim().split("\n").at(-1))
        : "";
    const detail = stderr ? `${message.split("\n")[0]}: ${stderr}` : message;

    checks.push({ id, passed: false, detail: detail.slice(0, 400) });
  }
}

function ensure(condition, code) {
  if (!condition) {
    throw new Error(code);
  }
}

async function processTable() {
  const { stdout } = await run("ps", ["-axww", "-o", "pid=,ppid=,comm="], {
    maxBuffer: 8 * 1024 * 1024,
  });

  return stdout
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/u))
    .filter((match) => match !== null)
    .map((match) => ({ pid: Number(match[1]), ppid: Number(match[2]), path: match[3] }));
}

async function noOtherPipeline() {
  const { stdout } = await run("ps", ["-axww", "-o", "pid=,command="], {
    maxBuffer: 8 * 1024 * 1024,
  });
  const others = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) =>
      /^\d+\s+\S*\bnode\s+(?:\S+\/)?(?:scripts\/verify-pro\.mjs|tests\/pro\/run\.mjs)\b/u.test(
        line,
      ),
    )
    .filter((line) => !line.startsWith(`${process.pid} `));

  ensure(others.length === 0, `QUALIFICATION_ALREADY_RUNNING: ${others.join(" | ")}`);
}

async function noRetainedLocks() {
  const names = await readdir(".runtime").catch(() => []);
  const locks = names.filter((name) => name.endsWith(".lock"));

  ensure(locks.length === 0, `RETAINED_LOCKS: ${locks.join(", ")}`);
}

async function acPower() {
  const { stdout } = await run("pmset", ["-g", "batt"]);

  ensure(stdout.includes("'AC Power'"), "HOST_NOT_ON_AC_POWER");

  return stdout.split("\n")[0];
}

/**
 * Counts interactive applications as LaunchServices sees them: entries of type Foreground whose
 * process is alive. Background agents (security, VPN, menu-bar helpers) are not interactive and
 * stay; an entry whose process has exited is stale and is ignored. The launcher's own command
 * text is never matched.
 */
async function quietHost(allowedApps) {
  const { stdout } = await run("lsappinfo", ["list"], { maxBuffer: 16 * 1024 * 1024 });
  const live = new Set((await processTable()).map((entry) => entry.pid));
  const interactive = new Set();
  let name = "";

  for (const line of stdout.split("\n")) {
    const header = line.match(/^\s*\d+\) "(.+?)" ASN:/u);

    if (header !== null) {
      name = header[1];
      continue;
    }

    const process = line.match(/^\s*pid = (\d+) .*type="Foreground"/u);
    const exited = line.includes("(exited-with-subordinates)");

    if (process !== null && !exited && live.has(Number(process[1]))) {
      interactive.add(name);
    }
  }

  const busy = [...interactive].filter((entry) => !allowedApps.includes(entry)).sort();

  ensure(busy.length === 0, `HOST_NOT_QUIET: ${busy.join(", ")}`);

  return `interactive applications: ${[...interactive].sort().join(", ") || "none"}`;
}

async function guest(script) {
  const { stdout } = await run(
    "colima",
    ["ssh", "--profile", colimaProfile, "--", "sudo", "-n", "sh", "-c", script],
    { timeout: 30000 },
  );

  return stdout.trim();
}

/** One round trip: the offset is measured against the midpoint and its uncertainty is half the trip. */
async function guestClockOffset() {
  const before = Date.now() / 1000;
  const guestSeconds = Number(await guest("date +%s.%N"));
  const after = Date.now() / 1000;
  const offset = guestSeconds - (before + after) / 2;
  const uncertainty = (after - before) / 2;

  ensure(Number.isFinite(offset), "GUEST_CLOCK_UNREADABLE");
  ensure(
    Math.abs(offset) - uncertainty <= clockOffsetLimitSeconds,
    `GUEST_CLOCK_NOT_READY: offset ${offset.toFixed(3)} s, uncertainty ${uncertainty.toFixed(3)} s`,
  );

  return `offset ${offset.toFixed(3)} s, uncertainty ${uncertainty.toFixed(3)} s`;
}

async function guestClockPolicy() {
  const output = await guest(
    [
      `sha256sum ${clockDropIn} | cut -d' ' -f1`,
      "pid=$(systemctl show lima-guestagent.service -p MainPID --value)",
      "grep '^CapBnd:' /proc/$pid/status | cut -f2",
      "timedatectl show -p NTPSynchronized --value",
    ].join("; "),
  );
  const [dropInSha256, capabilityBounding, ntpSynchronized] = output
    .split("\n")
    .map((line) => line.trim());

  ensure(
    dropInSha256 === clockDropInSha256,
    `GUEST_CLOCK_DROP_IN_MISSING_OR_CHANGED: ${dropInSha256}`,
  );
  ensure(
    (BigInt(`0x${capabilityBounding}`) & capSysTime) === 0n,
    `GUEST_AGENT_HAS_CAP_SYS_TIME: ${capabilityBounding}`,
  );
  ensure(ntpSynchronized === "yes", `GUEST_CLOCK_NOT_NTP_SYNCHRONIZED: ${ntpSynchronized}`);

  return `drop-in present, CapBnd ${capabilityBounding}, NTP synchronized`;
}

async function pipelinePreflight() {
  try {
    const { stdout } = await run(
      process.execPath,
      ["scripts/verify-pro.mjs", ...options.pipeline, "--preflight"],
      { maxBuffer: 8 * 1024 * 1024 },
    );

    return JSON.parse(stdout).preflight.checks.length + " pipeline checks passed";
  } catch (error) {
    const report = typeof error.stdout === "string" ? error.stdout : "";
    const failed = report
      ? JSON.parse(report).preflight.checks.filter((entry) => !entry.passed)
      : [];
    const summary = failed.map((entry) => `${entry.id}: ${entry.detail}`).join("; ");

    const reason = summary || (error instanceof Error ? error.message : String(error));

    throw new Error(`PIPELINE_PREFLIGHT_FAILED: ${reason}`, { cause: error });
  }
}

async function launch() {
  const stamp = new Date().toISOString().replaceAll(":", "-");
  const directory = resolve("docs/evidence/pro", `${stamp}-full-qualification`);

  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(
    join(directory, "launcher.json"),
    `${JSON.stringify({ startedAt: new Date().toISOString(), options, checks }, null, 2)}\n`,
    { flag: "wx" },
  );

  const pipelineLog = await open(join(directory, "pipeline.log"), "wx", 0o600);
  const pipeline = spawn(
    process.execPath,
    ["scripts/verify-pro.mjs", ...options.pipeline, "--execute"],
    {
      stdio: ["ignore", pipelineLog.fd, pipelineLog.fd],
    },
  );
  const assertion = spawn("caffeinate", ["-dimsu", "-w", String(pipeline.pid)], {
    stdio: "ignore",
  });
  const observer = spawn(
    "python3",
    [
      "scripts/qualification/host-cpu-observer.py",
      "--output",
      join(directory, "host-cpu-observer.jsonl"),
      "--match",
      observerMatch,
      "--max-seconds",
      String(options.maxSeconds),
    ],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  const powerLog = await open(join(directory, "power.log"), "wx", 0o600);
  const powerTimer = setInterval(() => {
    run("pmset", ["-g", "batt"]).then(
      ({ stdout }) => powerLog.appendFile(`${new Date().toISOString()} ${stdout.split("\n")[0]}\n`),
      () => powerLog.appendFile(`${new Date().toISOString()} pmset unavailable\n`),
    );
  }, 60000);

  process.stdout.write(`[pqe] pipeline pid ${pipeline.pid} started; records: ${directory}\n`);

  const code = await new Promise((accept) => {
    pipeline.once("exit", (exit, signal) => accept(exit ?? (signal ? 128 : 1)));
  });

  clearInterval(powerTimer);
  observer.kill("SIGTERM");
  assertion.kill("SIGTERM");
  await pipelineLog.close();
  await powerLog.close();
  await writeFile(
    join(directory, "exit.json"),
    `${JSON.stringify({ endedAt: new Date().toISOString(), pipelineExitCode: code }, null, 2)}\n`,
    { flag: "wx" },
  );

  process.stdout.write(`[pqe] pipeline exited with ${code}; records: ${directory}\n`);

  return code;
}
