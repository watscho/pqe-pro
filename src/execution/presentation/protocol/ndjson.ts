import type { EventEncoder } from "../../application/bounded-event-channel.ts";
export function ndjsonEncoder<T>(): EventEncoder<T> {
  return Object.freeze({
    encode: (event: T) => new TextEncoder().encode(JSON.stringify(event) + "\n"),
  });
}
