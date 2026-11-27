import assert from "node:assert/strict";
import test from "node:test";
import { fetchFingerprintWindow } from "../pro/native-fingerprint-window.mjs";
import { submitFingerprintQuery } from "./fingerprint-protocol-fixture.mjs";

const cursor = `pqe_fp_${"a".repeat(32)}`;
const configuration = (expectedRows) => ({
  cursor,
  text: `DECLARE "${cursor}" NO SCROLL CURSOR FOR SELECT $1`,
  values: ["bound ' Unicode 🧭"],
  expectedRows,
});
const row = (index) => ({
  row_hash: "a".repeat(64),
  cursor_key: [`item-${index}`],
  tuple_id: `(0,${index + 1})`,
});

function fixture(count, options = {}) {
  let offset = 0;
  const state = { calls: 0, ready: false, commands: [], batches: [], query: undefined };
  const client = {
    pipeline: false,
    query(query) {
      state.calls += 1;
      state.query = query;
      void submitFingerprintQuery(
        query,
        async (request) => {
          state.commands.push(request);
          if (request.text.startsWith("FETCH ")) {
            const amount = Math.min(512, count - offset);
            const result = {
              rows: Array.from({ length: amount }, (_value, index) => row(offset + index)),
            };
            offset += amount;
            return options.fetch?.(result) ?? result;
          }
          return { command: request.text === "ROLLBACK" ? "ROLLBACK" : "DECLARE", rows: [] };
        },
        {
          ...options,
          beforeReady(query, connection) {
            options.beforeReady?.(query, connection);
            state.ready = true;
          },
        },
      );
    },
  };
  return { client, state };
}

for (const count of [0, 1, 511, 512, 513, 1024]) {
  test(`one native window streams all ${count} rows with bounded buffers and positive rollback`, async () => {
    const value = fixture(count);
    const observed = [];
    const result = await fetchFingerprintWindow(value.client, configuration(count), (batch) => {
      assert.ok(batch.length > 0 && batch.length <= 512);
      observed.push(...batch);
    });
    assert.deepEqual(result, { rows: count, rollbackConfirmed: true });
    assert.deepEqual(
      observed,
      Array.from({ length: count }, (_value, index) => row(index)),
    );
    assert.equal(value.state.ready, true);
    assert.equal(value.state.calls, 1);
    assert.deepEqual(value.state.commands[0].values, configuration(count).values);
    assert.equal(value.state.commands.at(-1).text, "ROLLBACK");
    assert.equal(value.state.commands.length, Math.ceil(count / 512) + 3);
    assert.equal(value.state.query.listenerCount("row"), 0);
    assert.ok(value.state.query._results.every((result) => result.rows.length === 0));
  });
}

for (const [name, change] of [
  ["missing rollback", (query) => query._results.pop()],
  [
    "wrong rollback command",
    (query) => {
      query._results.at(-1).command = "COMMIT";
    },
  ],
  [
    "rollback count",
    (query) => {
      query._results.at(-1).rowCount = 0;
    },
  ],
  [
    "driver row accumulation",
    (query) => {
      query._results[1].rows.push(row(0));
    },
  ],
  [
    "wrong fetch count",
    (query) => {
      query._results[1].rowCount = 0;
    },
  ],
  [
    "wrong fetch tag",
    (query) => {
      query._results[1].command = "SELECT";
    },
  ],
  [
    "wrong field format",
    (query) => {
      query._results[1].fields = query._results[1].fields.map((field) => ({
        ...field,
        format: "binary",
      }));
    },
  ],
  [
    "nonempty final EOF",
    (query) => {
      query._results.at(-2).rowCount = 1;
    },
  ],
]) {
  test(`native window rejects ${name} without a rollback receipt`, async () => {
    const value = fixture(1, { beforeReady: change });
    await assert.rejects(fetchFingerprintWindow(value.client, configuration(1), () => {}));
    assert.equal(value.state.ready, true);
    assert.equal(value.state.query.listenerCount("row"), 0);
  });
}

for (const thrown of [new Error("SINK_FAILURE"), undefined]) {
  test(`sink failure (${String(thrown)}) observes original ReadyForQuery before rejecting`, async () => {
    const release = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const value = fixture(513, {
      async fetch(response) {
        return response;
      },
    });
    const execute = value.client.query;
    value.client.query = (query) => {
      const original = query.handleReadyForQuery.bind(query);
      query.handleReadyForQuery = (connection) => {
        entered.resolve();
        void release.promise.then(() => original(connection));
      };
      execute(query);
    };
    let settled = false;
    const pending = fetchFingerprintWindow(value.client, configuration(513), () => {
      throw thrown;
    });
    const observed = pending.then(
      () => {
        settled = true;
      },
      (error) => {
        settled = true;
        assert.equal(error, thrown);
      },
    );
    await entered.promise;
    assert.equal(settled, false);
    assert.equal(value.state.commands.at(-1).text, "ROLLBACK");
    release.resolve();
    await observed;
    assert.equal(value.state.query.listenerCount("row"), 0);
  });
}

test("native window rejects count drift and malformed input before dispatch where possible", async () => {
  for (const config of [
    { ...configuration(1), cursor: "foreign" },
    { ...configuration(1), text: "SELECT $1" },
    { ...configuration(1), expectedRows: -1 },
    { ...configuration(1), expectedRows: 262145 },
    { ...configuration(1), values: [] },
    { ...configuration(1), unknown: true },
  ]) {
    const value = fixture(1);
    await assert.rejects(fetchFingerprintWindow(value.client, config, () => {}));
    assert.equal(value.state.calls, 0);
  }
  const pipeline = fixture(1);
  pipeline.client.pipeline = true;
  await assert.rejects(fetchFingerprintWindow(pipeline.client, configuration(1), () => {}));
  assert.equal(pipeline.state.calls, 0);
  const short = fixture(0);
  await assert.rejects(fetchFingerprintWindow(short.client, configuration(1), () => {}));
  const excess = fixture(2);
  await assert.rejects(fetchFingerprintWindow(excess.client, configuration(1), () => {}));
});

test("unexpected portal suspension rejects without submitting another command", async () => {
  const value = fixture(1, {
    beforeReady(query, connection) {
      query.handlePortalSuspended(connection);
    },
  });
  await assert.rejects(
    fetchFingerprintWindow(value.client, configuration(1), () => {}),
    /UNEXPECTED_PORTAL_SUSPENSION/u,
  );
  assert.equal(value.state.commands.length, 4);
});

for (const frame of ["command", "description"]) {
  test(`native window bounds ${frame} metadata before final ReadyForQuery`, async () => {
    let retained;
    const value = fixture(1, {
      beforeReady(query, connection) {
        retained = query._results;
        assert.equal(retained.length, 4);
        for (let index = 0; index < 10000; index += 1) {
          if (frame === "command") {
            query.handleCommandComplete({ text: "FETCH 0" }, connection);
          } else {
            query.handleRowDescription({ fields: [] });
          }
        }
        assert.equal(query._results, retained);
        assert.equal(query._results.length, 4);
      },
    });
    await assert.rejects(
      fetchFingerprintWindow(value.client, configuration(1), () => {}),
      frame === "command" ? /NATIVE_FINGERPRINT_RESULT_COUNT/u : /NATIVE_FINGERPRINT_FETCH_FIELDS/u,
    );
    assert.equal(value.state.ready, true);
    assert.equal(value.state.query.listenerCount("row"), 0);
    assert.ok(retained.every((result) => result.rows.length === 0));
  });
}

for (const [name, fields] of [
  [
    "oversized description",
    Array.from({ length: 1024 }, () => ({ name: "foreign", dataTypeID: 25, format: "text" })),
  ],
  ["sparse description", Array(3)],
  [
    "wrong parser OID",
    [
      { name: "row_hash", dataTypeID: 114, format: "text" },
      { name: "cursor_key", dataTypeID: 114, format: "text" },
      { name: "tuple_id", dataTypeID: 25, format: "text" },
    ],
  ],
]) {
  test(`native window refuses ${name} before installing driver field parsers`, async () => {
    const value = fixture(1, { fetch: (response) => ({ ...response, fields }) });
    let consumed = false;
    await assert.rejects(
      fetchFingerprintWindow(value.client, configuration(1), () => {
        consumed = true;
      }),
      /NATIVE_FINGERPRINT_FETCH_FIELDS/u,
    );
    assert.equal(consumed, false);
    assert.deepEqual(value.state.query._result.fields, []);
    assert.equal(value.state.query.listenerCount("row"), 0);
  });
}

test("native window refuses an unsupported driver protocol before sending SQL", async () => {
  const value = fixture(1, {
    inspectConnection(connection) {
      delete connection.describe;
    },
  });
  await assert.rejects(
    fetchFingerprintWindow(value.client, configuration(1), () => {}),
    /NATIVE_FINGERPRINT_DRIVER_PROTOCOL/u,
  );
  assert.deepEqual(value.state.commands, []);
  assert.equal(value.state.query.listenerCount("row"), 0);
});
