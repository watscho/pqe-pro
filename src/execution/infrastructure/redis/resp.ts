import { SourceFailure } from "../../application/source-failure.ts";

const maximum = 65536;
const invalid = () => new SourceFailure("invalid_response", "INVALID_RESULT");
const oversized = () => new SourceFailure("invalid_response", "RESPONSE_LIMIT");

export function command(args: readonly string[]): Buffer {
  const bytes = Buffer.from(
    "*" +
      String(args.length) +
      "\r\n" +
      args
        .map((value) => "$" + String(Buffer.byteLength(value)) + "\r\n" + value + "\r\n")
        .join(""),
  );
  if (bytes.length > 16384) {
    throw oversized();
  }
  return bytes;
}

/** Replies about the request or the account of the host. Other errors speak about the server. */
const hostMistake = /^-(NOAUTH|NOPERM|WRONGPASS|WRONGTYPE)(?: |$)/u;
type Reply = { error: true; mistake?: string } | { error: false; values: (string | null)[] };

/** Exactly one RESP2 reply per phase. Lengths never determine an allocation. */
export class RedisReply {
  readonly #buffer = Buffer.allocUnsafe(maximum);
  #end = 0;
  #offset = 0;
  #expected: "OK" | "bulk" | number;
  #values: (string | null)[] = [];
  #length: number | undefined;
  constructor(expected: "OK" | "bulk" | number) {
    this.#expected = expected;
  }

  push(chunk: Buffer): Reply | undefined {
    if (chunk.length > maximum - this.#end) {
      throw oversized();
    }
    chunk.copy(this.#buffer, this.#end);
    this.#end += chunk.length;
    const data = this.#buffer.subarray(0, this.#end);
    while (this.#offset < this.#end) {
      if (this.#length === undefined) {
        const end = data.indexOf("\r\n", this.#offset);
        if (end < 0) {
          if (data.length - this.#offset > 512) {
            throw invalid();
          }
          return;
        }
        if (end - this.#offset > 512) {
          throw invalid();
        }
        const header = data.toString("latin1", this.#offset, end);
        this.#offset = end + 2;
        if (
          /^-\w[\x20-\x7e]*$/u.test(header) &&
          this.#offset === this.#end &&
          this.#values.length === 0 &&
          this.#arraySize === undefined
        ) {
          const mistake = hostMistake.exec(header)?.[1];
          return mistake === undefined ? { error: true } : { error: true, mistake };
        }
        if (this.#expected === "OK") {
          if (header !== "+OK" || this.#offset !== this.#end) {
            throw invalid();
          }
          return { error: false, values: [] };
        }
        if (typeof this.#expected === "number" && this.#arraySize === undefined) {
          if (header !== "*" + String(this.#expected)) {
            throw invalid();
          }
          this.#arraySize = this.#expected;
          continue;
        }
        if (!/^\$(?:-1|0|[1-9][0-9]*)$/u.test(header)) {
          throw invalid();
        }
        this.#length = Number(header.slice(1));
        if (this.#length > maximum - this.#offset - 2 && this.#length !== -1) {
          throw oversized();
        }
      }
      if (this.#length === -1) {
        this.#values.push(null);
      } else {
        const end = this.#offset + this.#length;
        if (data.length < end + 2) {
          return;
        }
        if (data[end] !== 13 || data[end + 1] !== 10) {
          throw invalid();
        }
        try {
          this.#values.push(
            new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
              data.subarray(this.#offset, end),
            ),
          );
        } catch {
          throw invalid();
        }
        this.#offset = end + 2;
      }
      this.#length = undefined;
      if (this.#values.length === (this.#arraySize ?? 1)) {
        if (this.#offset !== this.#end) {
          throw invalid();
        }
        return { error: false, values: this.#values };
      }
    }
    return;
  }
  #arraySize: number | undefined;
}
