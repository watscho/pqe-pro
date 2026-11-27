import { z } from "zod";

const neighbor = z.strictObject({
  ip: z.ipv4(),
  mac: z.string().regex(/^[a-f0-9]{2}(?::[a-f0-9]{2}){5}$/u),
  complete: z.boolean(),
});

/** Keep the bounded neighbor table in memory; evidence emits only a match classification. */
export function sourceNeighbors(output: string): z.infer<typeof neighbor>[] {
  if (Buffer.byteLength(output) > 16384) {
    throw new Error("SOURCE_NEIGHBOR_OBSERVATION_BOUND");
  }

  const lines = output.trim().split("\n");
  if (lines.length > 65 || !lines[0]?.startsWith("IP address")) {
    throw new Error("SOURCE_NEIGHBOR_OBSERVATION_FORMAT");
  }

  const rows = lines.slice(1).map((line) => {
    const fields = line.trim().split(/\s+/u);
    if (!["0x0", "0x2", "0x6"].includes(fields[2] ?? "")) {
      throw new Error("SOURCE_NEIGHBOR_OBSERVATION_FORMAT");
    }

    return { ip: fields[0], mac: fields[3], complete: fields[2] !== "0x0" };
  });
  const parsed = z.array(neighbor).max(64).safeParse(rows);
  if (!parsed.success || new Set(parsed.data.map((entry) => entry.ip)).size !== rows.length) {
    throw new Error("SOURCE_NEIGHBOR_OBSERVATION_FORMAT");
  }

  return parsed.data;
}
