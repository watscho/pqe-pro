import { execFile } from "node:child_process";
import { totalmem } from "node:os";
import { z } from "zod";

const maximumOutputBytes = 16 * 1024;
const counter = z
  .string()
  .regex(/^(?:0|[1-9][0-9]{0,19})$/u)
  .pipe(
    z
      .string()
      .refine(
        (value) => BigInt(value) <= 18446744073709551615n,
        "HOST_MEMORY_COUNTER_OUT_OF_RANGE",
      ),
  );

export const hostMemorySnapshotSchema = z
  .strictObject({
    totalMemoryBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    freePercent: z.number().int().min(0).max(100),
    pageSizeBytes: z
      .number()
      .int()
      .min(4096)
      .max(65536)
      .refine((value) => (value & (value - 1)) === 0, "HOST_MEMORY_PAGE_SIZE_INVALID"),
    swapIns: counter,
    swapOuts: counter,
  })
  .readonly();

export type HostMemorySnapshot = z.infer<typeof hostMemorySnapshotSchema>;
export type HostMemoryReadOptions = Readonly<{ timeoutMs: number; signal?: AbortSignal }>;
type HostMemoryCommand = "/usr/bin/memory_pressure" | "/usr/bin/vm_stat";
type CommandReader = (
  command: HostMemoryCommand,
  options: HostMemoryReadOptions,
) => Promise<string>;

function singleCapture(text: string, label: string, pattern: RegExp): string {
  if (Buffer.byteLength(text, "utf8") > maximumOutputBytes) {
    throw new Error("HOST_MEMORY_OUTPUT_TOO_LARGE");
  }

  const matches = [...text.matchAll(pattern)];
  const labelledLines = text.split(/\r?\n/u).filter((line) => line.startsWith(label));
  const value = matches[0]?.[1];
  if (matches.length !== 1 || labelledLines.length !== 1 || value === undefined) {
    throw new Error("HOST_MEMORY_OUTPUT_INVALID");
  }

  return value;
}

export function parseMacHostMemory(
  pressure: string,
  statistics: string,
  totalMemoryBytes: number,
): HostMemorySnapshot {
  const freePercent = singleCapture(
    pressure,
    "System-wide memory free percentage:",
    /^System-wide memory free percentage:[ \t]*([0-9]{1,3})%[ \t]*$/gmu,
  );
  const pageSize = singleCapture(
    statistics,
    "Mach Virtual Memory Statistics:",
    /^Mach Virtual Memory Statistics: \(page size of ([0-9]{4,5}) bytes\)[ \t]*$/gmu,
  );
  const swapIns = singleCapture(statistics, "Swapins:", /^Swapins:[ \t]*([0-9]+)\.[ \t]*$/gmu);
  const swapOuts = singleCapture(statistics, "Swapouts:", /^Swapouts:[ \t]*([0-9]+)\.[ \t]*$/gmu);

  return hostMemorySnapshotSchema.parse({
    totalMemoryBytes,
    freePercent: Number(freePercent),
    pageSizeBytes: Number(pageSize),
    swapIns,
    swapOuts,
  });
}

function readCommand(command: HostMemoryCommand, options: HostMemoryReadOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    let result: string | undefined;
    const child = execFile(
      command,
      command === "/usr/bin/memory_pressure" ? ["-Q"] : [],
      {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C" },
        timeout: options.timeoutMs,
        maxBuffer: maximumOutputBytes,
        killSignal: "SIGKILL",
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (error, stdout) => {
        if (error === null) {
          result = stdout;
        }
      },
    );

    // Completion owns process exit and closed pipes, including timeout and abort failures.
    child.once("close", () => {
      if (result === undefined) {
        reject(new Error("HOST_MEMORY_COMMAND_UNAVAILABLE"));
        return;
      }

      resolve(result);
    });
  });
}

export async function readMacHostMemory(
  options: HostMemoryReadOptions,
  dependencies: Readonly<{
    platform?: NodeJS.Platform;
    totalMemory?: () => number;
    command?: CommandReader;
  }> = {},
): Promise<HostMemorySnapshot> {
  z.number().int().min(1).max(1000).parse(options.timeoutMs);
  if ((dependencies.platform ?? process.platform) !== "darwin") {
    throw new Error("HOST_MEMORY_PLATFORM_UNSUPPORTED");
  }
  options.signal?.throwIfAborted();

  const command = dependencies.command ?? readCommand;
  const results = await Promise.allSettled([
    Promise.resolve().then(() => command("/usr/bin/memory_pressure", options)),
    Promise.resolve().then(() => command("/usr/bin/vm_stat", options)),
  ]);
  const pressure = results[0];
  const statistics = results[1];
  if (pressure?.status !== "fulfilled" || statistics?.status !== "fulfilled") {
    throw new Error("HOST_MEMORY_SNAPSHOT_UNAVAILABLE");
  }
  options.signal?.throwIfAborted();

  return parseMacHostMemory(
    pressure.value,
    statistics.value,
    (dependencies.totalMemory ?? totalmem)(),
  );
}
