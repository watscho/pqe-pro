const disabledFlags: readonly string[] = Object.freeze([]);

export const cpuProfilingFlags: readonly string[] = Object.freeze([
  "--prof",
  "--prof-sampling-interval=5000",
  "--logfile=-",
  "--no-logfile-per-isolate",
  "--no-log-source-code",
]);

export const profilingStartupLogBytes = 8 * 1024 * 1024;

export const controlCpuInspectorFlags: readonly string[] = Object.freeze([
  "--inspect=127.0.0.1:9229",
]);

/** The failed rc12 comparison has a separate diagnostic path; witness grants stay closed. */
export function resolveControlCpuProfiling(
  mode: string,
  profile: string,
  qualificationSet: string,
  value: unknown,
): boolean {
  if (value === undefined) {
    return false;
  }

  if (
    value !== "1" ||
    mode !== "comparison" ||
    profile !== "pg17" ||
    qualificationSet !== "candidate-20261112-m5-rc12"
  ) {
    throw new Error("CONTROL_CPU_REQUIRES_RC12_PG17_COMPARISON_DIAGNOSTIC");
  }

  return true;
}

/** CPU profiling belongs only to the explicitly non-release control diagnostic. */
export function resolveCpuProfiling(mode: string, value: unknown): readonly string[] {
  if (value === undefined) {
    return disabledFlags;
  }

  if (value !== "1" || mode !== "control-witness") {
    throw new Error("CPU_PROFILING_REQUIRES_CONTROL_WITNESS");
  }

  return cpuProfilingFlags;
}

/** The controller still publishes exactly one startup JSON record among V8 CSV lines. */
export function controllerStartupLine(output: string, profiled: boolean): string {
  if (!profiled) {
    return output.trim().split("\n").at(-1) ?? "";
  }

  if (Buffer.byteLength(output) > profilingStartupLogBytes) {
    throw new Error("PROFILED_STARTUP_LOG_BOUND");
  }

  const records = output.split("\n").filter((line) => line.startsWith("{"));
  if (records.length !== 1 || records[0] === undefined || records[0].length > 4096) {
    throw new Error("PROFILED_CONTROLLER_STARTUP_RECORD_INVALID");
  }

  return records[0];
}

/** Preserve structured stdout and all stderr; worker schemas keep their own strict bounds. */
export function profiledWorkerStartupOutput(stdout: string, stderr: string): string {
  if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > profilingStartupLogBytes) {
    throw new Error("PROFILED_STARTUP_LOG_BOUND");
  }

  return (
    stdout
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .join("\n") +
    "\n" +
    stderr
  );
}
