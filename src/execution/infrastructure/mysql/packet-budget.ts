import { SourceFailure } from "../../application/source-failure.ts";

const headerBytes = 4;

/** Bound an uncompressed exchange before mysql2 retains, assembles or decodes any payload. */
export class MysqlPacketBudget {
  #header = Buffer.alloc(headerBytes);
  #used = 0;
  #frame: Buffer | undefined;
  #remaining: number;
  #discarded = false;
  #trailing = false;

  readonly #maximum: number;
  readonly #forward: (frame: Buffer) => void;

  constructor(maximum: number, forward: (frame: Buffer) => void) {
    this.#maximum = maximum;
    this.#forward = forward;
    this.#remaining = maximum;
  }

  hasPendingData(): boolean {
    return this.#used !== 0 || this.#trailing;
  }

  reset(): void {
    if (this.#discarded || this.hasPendingData()) {
      throw new SourceFailure("transport", "UPSTREAM_ERROR");
    }
    this.#remaining = this.#maximum;
  }

  discard(): void {
    this.#discarded = true;
    this.#frame = undefined;
    this.#used = 0;
  }

  push(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length && !this.#discarded) {
      if (!this.#frame) {
        const count = Math.min(headerBytes - this.#used, chunk.length - offset);
        chunk.copy(this.#header, this.#used, offset, offset + count);
        offset += count;
        this.#used += count;
        if (this.#used < headerBytes) {
          return;
        }
        const size = headerBytes + this.#header.readUIntLE(0, 3);
        if (size > this.#remaining) {
          throw new SourceFailure("invalid_response", "RESPONSE_LIMIT");
        }
        this.#remaining -= size;
        this.#frame = Buffer.allocUnsafe(size);
        this.#header.copy(this.#frame);
      }
      const frame = this.#frame;
      const count = Math.min(frame.length - this.#used, chunk.length - offset);
      chunk.copy(frame, this.#used, offset, offset + count);
      offset += count;
      this.#used += count;
      if (this.#used === frame.length) {
        this.#used = 0;
        this.#frame = undefined;
        this.#trailing = offset < chunk.length;
        try {
          this.#forward(frame);
        } finally {
          this.#trailing = false;
        }
      }
    }
  }
}
