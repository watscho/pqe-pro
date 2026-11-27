import { open, type FileHandle } from "node:fs/promises";
import { limits } from "./model.ts";
export class Journal {
  #file: FileHandle;
  #pending = Promise.resolve();
  #queuedBytes = 0;
  #failed = false;
  private constructor(file: FileHandle) {
    this.#file = file;
  }
  static async create(path: string): Promise<Journal> {
    return new Journal(await open(path, "wx", 0o600));
  }
  append(value: unknown): Promise<void> {
    const bytes = Buffer.from(JSON.stringify(value) + "\n");
    if (
      this.#failed ||
      bytes.length > 65536 ||
      this.#queuedBytes + bytes.length > limits.maximumJournalQueueBytes
    ) {
      this.#failed = true;
      return Promise.reject(new Error("BOUNDED_EVIDENCE_WRITER_GATE"));
    }
    this.#queuedBytes += bytes.length;
    const write = this.#pending.then(async () => {
      await this.#file.writeFile(bytes);
    });
    this.#pending = write.then(
      () => {
        this.#queuedBytes -= bytes.length;
      },
      () => {
        this.#queuedBytes -= bytes.length;
        this.#failed = true;
      },
    );
    return write;
  }
  async checkpoint(value: unknown): Promise<void> {
    try {
      await this.append(value);
      await this.#pending;
      await this.#file.sync();
    } catch (error) {
      this.#failed = true;
      throw error;
    }
  }
  async close(): Promise<void> {
    await this.#pending;
    await this.#file.sync();
    await this.#file.close();
    if (this.#failed) {
      throw new Error("EVIDENCE_WRITER_FAILED");
    }
  }
}
