import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { PostgresFrameGuard } from "../src/execution/infrastructure/postgres/bounded-client.ts";
function frame(type: number, bytes: number): Buffer {
  const value = Buffer.alloc(bytes + 5);
  value[0] = type;
  value.writeUInt32BE(bytes + 4, 1);
  return value;
}
void test("PostgreSQL frame guard preserves all split points before the pinned parser", async () => {
  const data = Buffer.concat([frame(0x4b, 8), frame(0x44, 128), frame(0x5a, 1)]);
  for (let split = 0; split <= data.length; split++) {
    const output: Buffer[] = [];
    await pipeline(
      Readable.from([data.subarray(0, split), data.subarray(split)]),
      new PostgresFrameGuard(),
      async function (source: AsyncIterable<unknown>) {
        for await (const chunk of source) {
          assert.ok(Buffer.isBuffer(chunk));
          output.push(chunk);
        }
      },
    );
    assert.deepEqual(Buffer.concat(output), data);
  }
});
void test("PostgreSQL frame guard rejects oversized and variable cancellation keys before payload allocation", async () => {
  for (const [data, code] of [
    [frame(0x4b, 16).subarray(0, 5), "UNSUPPORTED_BACKEND_KEY_FORMAT"],
    [frame(0x44, 1000000).subarray(0, 5), "POSTGRES_FRAME_LIMIT"],
    [frame(0x44, 5).subarray(0, 7), "TRUNCATED_POSTGRES_FRAME"],
  ] as const) {
    await assert.rejects(
      pipeline(
        Readable.from([data]),
        new PostgresFrameGuard(),
        async function (source: AsyncIterable<unknown>) {
          for await (const chunk of source) {
            assert.fail(`Unexpected output ${String(chunk)}`);
          }
        },
      ),
      new RegExp(code, "u"),
    );
  }
});
