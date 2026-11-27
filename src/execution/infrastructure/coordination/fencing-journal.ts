import { mkdir, open, link, unlink } from "node:fs/promises";
import { resolve, join, dirname } from "node:path";
import { randomUUID, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { RuntimeBinding, RuntimeReceipt } from "../../application/distributed-ports.ts";
import { parseBoundedJson } from "../../../shared/application/bounded-json.ts";
const binding = z.strictObject({
  generation: z.uuid(),
  runtimeId: z.string().min(1).max(128),
  containerId: z.string().regex(/^[a-f0-9]{64}$/u),
  artifactHash: z.string().regex(/^[a-f0-9]{64}$/u),
});
const exit = z.strictObject({
  image: z.string(),
  exitCode: z.number().int(),
  finishedAt: z.string(),
});
const receipt = binding.extend({
  action: z.enum(["fenced", "quiescent"]),
  proof: z.string().max(4096),
});
const record = z.discriminatedUnion("phase", [
  z.strictObject({ phase: z.literal("intent"), binding }),
  z.strictObject({ phase: z.literal("exited"), binding, exit }),
  z.strictObject({ phase: z.literal("complete"), binding, receipt }),
]);
const signedRecord = z.strictObject({
  version: z.literal(2),
  data: record,
  mac: z.string().regex(/^[a-f0-9]{64}$/u),
});
export type FencingRecord = z.infer<typeof record>;
export interface FencingJournal {
  read(binding: RuntimeBinding): Promise<FencingRecord | null>;
  write(value: FencingRecord): Promise<void>;
}
/** Immutable, fsync-published phase records. Corrupt/partial/conflicting state is never reset. */
export class FileFencingJournal implements FencingJournal {
  #directory: string;
  #failed = false;
  #key: Buffer;
  constructor(directory: string, key: Uint8Array) {
    if (key.byteLength !== 32) {
      throw new Error("INVALID_FENCING_JOURNAL_KEY");
    }
    this.#directory = resolve(directory);
    this.#key = Buffer.from(key);
  }
  async #text(path: string): Promise<string> {
    const file = await open(path, "r");
    try {
      const buffer = Buffer.alloc(8193);
      let used = 0;
      while (used < buffer.length) {
        const result = await file.read(buffer, used, buffer.length - used, null);
        if (!result.bytesRead) {
          return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, used));
        }
        used += result.bytesRead;
      }
      throw new Error("FENCING_RECORD_LIMIT");
    } finally {
      await file.close();
    }
  }
  #decode(raw: unknown): FencingRecord {
    const parsed = signedRecord.safeParse(raw);
    if (!parsed.success) {
      // Legacy completed receipts are still verified cryptographically by DockerRuntimeFencer.
      const legacy = record.parse(raw);
      if (legacy.phase !== "complete") {
        throw new Error("UNSIGNED_INCOMPLETE_FENCING_RECORD");
      }
      return legacy;
    }
    const expected = createHmac("sha256", this.#key)
      .update(JSON.stringify(parsed.data.data))
      .digest();
    if (!timingSafeEqual(expected, Buffer.from(parsed.data.mac, "hex"))) {
      throw new Error("INVALID_FENCING_PHASE_MAC");
    }
    return parsed.data.data;
  }
  #path(raw: RuntimeBinding, phase: FencingRecord["phase"]): string {
    const value = binding.parse(raw);
    return join(this.#directory, value.generation, value.containerId, `${phase}.json`);
  }
  async read(raw: RuntimeBinding): Promise<FencingRecord | null> {
    if (this.#failed) {
      throw new Error("FENCING_JOURNAL_PERMANENTLY_FENCED");
    }
    let expected: RuntimeBinding;
    try {
      expected = binding.parse(raw);
    } catch (error) {
      this.#failed = true;
      throw new Error("FENCING_JOURNAL_READ_UNCERTAIN", { cause: error });
    }
    for (const phase of ["complete", "exited", "intent"] as const) {
      let text: string;
      try {
        text = await this.#text(this.#path(expected, phase));
      } catch (error) {
        if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") {
          continue;
        }
        this.#failed = true;
        throw new Error("FENCING_JOURNAL_READ_UNCERTAIN", { cause: error });
      }
      try {
        if (text.length > 8192) {
          throw new Error("LIMIT");
        }
        const value = this.#decode(
          parseBoundedJson(text, { maxDepth: 8, maxKeys: 64, maxArrayItems: 16 }),
        );
        if (JSON.stringify(value.binding) !== JSON.stringify(expected) || value.phase !== phase) {
          throw new Error("IDENTITY");
        }
        return value;
      } catch {
        this.#failed = true;
        throw new Error("FENCING_JOURNAL_CORRUPT");
      }
    }
    return null;
  }
  async write(raw: FencingRecord): Promise<void> {
    if (this.#failed) {
      throw new Error("FENCING_JOURNAL_PERMANENTLY_FENCED");
    }
    const value = record.parse(raw);
    const target = this.#path(value.binding, value.phase);
    const directory = dirname(target);
    const temporary = `${target}.${randomUUID()}.pending`;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const file = await open(temporary, "wx", 0o600);
      try {
        const mac = createHmac("sha256", this.#key).update(JSON.stringify(value)).digest("hex");
        await file.writeFile(JSON.stringify({ version: 2, data: value, mac }) + "\n");
        await file.sync();
      } finally {
        await file.close();
      }
      try {
        await link(temporary, target);
      } catch (error) {
        if (!(error instanceof Error) || Reflect.get(error, "code") !== "EEXIST") {
          throw error;
        }
        const existing = this.#decode(JSON.parse(await this.#text(target)));
        if (JSON.stringify(existing) !== JSON.stringify(value)) {
          throw new Error("FENCING_RECORD_CONFLICT", { cause: error });
        }
      }
      const parent = await open(directory, "r");
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
      await unlink(temporary);
    } catch {
      this.#failed = true;
      throw new Error("FENCING_PERSISTENCE_UNCERTAIN");
    }
  }
}
export function completedReceipt(value: FencingRecord): RuntimeReceipt | null {
  return value.phase === "complete" ? value.receipt : null;
}
