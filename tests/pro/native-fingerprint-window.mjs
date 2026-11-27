import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { Query } from "pg";
import { z } from "zod";

const require = createRequire(import.meta.url);
const pageSize = 512;
const expectedFields = [
  ["row_hash", 25, "text"],
  ["cursor_key", 114, "text"],
  ["tuple_id", 25, "text"],
];
const maximumWindowRows = 32 * (32768 / 4);
const parameter = z.union([
  z.string().max(4096),
  z.array(z.string().max(1024)).max(64),
  z.number().int().nonnegative().max(maximumWindowRows),
]);
const configurationSchema = z.strictObject({
  cursor: z.string().regex(/^pqe_fp_[a-f0-9]{32}$/u),
  text: z.string().min(1).max(32768),
  values: z.array(parameter).min(1).max(66),
  expectedRows: z.number().int().nonnegative().max(maximumWindowRows),
});

/** pg 8.23.1 only: one granted window, parameterized DECLARE and one final protocol Sync. */
class FingerprintWindowQuery extends Query {
  #fetches;
  #fetchText;
  #started = false;
  #completed = 0;

  constructor(configuration, callback) {
    super({ text: configuration.text, values: configuration.values }, callback);
    this.#fetches = Math.ceil(configuration.expectedRows / pageSize) + 1;
    this.#fetchText = `FETCH FORWARD ${pageSize} FROM "${configuration.cursor}"`;
  }

  submit(connection) {
    for (const method of ["parse", "bind", "describe", "execute", "sync"]) {
      if (typeof connection?.[method] !== "function") {
        return new Error("NATIVE_FINGERPRINT_DRIVER_PROTOCOL");
      }
    }

    return super.submit(connection);
  }

  handleRowDescription(message) {
    if (this._canceledDueToError) {
      return;
    }
    const fields = message?.fields;
    if (
      this.#completed < 1 ||
      this.#completed > this.#fetches ||
      !Array.isArray(fields) ||
      fields.length !== expectedFields.length ||
      expectedFields.some(([name, oid, format], index) => {
        const field = fields[index];
        return field?.name !== name || field.dataTypeID !== oid || field.format !== format;
      })
    ) {
      this._canceledDueToError = new Error("NATIVE_FINGERPRINT_FETCH_FIELDS");
      return;
    }

    super.handleRowDescription(message);
    // Client query timeouts wrap callback, which would otherwise accumulate every row.
    this._accumulateRows = false;
  }

  handleCommandComplete(message, connection) {
    if (this._canceledDueToError) {
      return;
    }
    if (this.#completed >= this.#fetches + 2) {
      this._canceledDueToError = new Error("NATIVE_FINGERPRINT_RESULT_COUNT");
      return;
    }

    super.handleCommandComplete(message, connection);
    this.#completed += 1;
  }

  handlePortalSuspended() {
    // Every Execute uses rows=0; retain the original response through the queued Sync.
    if (!this._canceledDueToError) {
      this._canceledDueToError = new Error("NATIVE_FINGERPRINT_UNEXPECTED_PORTAL_SUSPENSION");
    }
  }

  _getRows(connection, rows) {
    assert.equal(this.#started, false, "NATIVE_FINGERPRINT_PORTAL_REENTRY");
    assert.ok(rows === undefined || rows === 0, "NATIVE_FINGERPRINT_PORTAL_LIMIT");
    this.#started = true;
    connection.execute({ portal: this.portal, rows: 0 });
    connection.parse({ text: this.#fetchText });

    for (let index = 0; index < this.#fetches; index += 1) {
      connection.bind({ portal: "", statement: "", values: [] });
      connection.describe({ type: "P", name: "" });
      connection.execute({ portal: "", rows: 0 });
    }

    connection.parse({ text: "ROLLBACK" });
    connection.bind({ portal: "", statement: "", values: [] });
    connection.describe({ type: "P", name: "" });
    connection.execute({ portal: "", rows: 0 });
    connection.sync();
  }
}

function assertEmptyCommand(result, command) {
  assert.equal(result?.command, command, "NATIVE_FINGERPRINT_COMMAND_ACK");
  assert.equal(result.rowCount, null, "NATIVE_FINGERPRINT_COMMAND_COUNT");
  assert.deepEqual(result.rows, [], "NATIVE_FINGERPRINT_DRIVER_ROW_ACCUMULATION");
  assert.deepEqual(result.fields, [], "NATIVE_FINGERPRINT_COMMAND_FIELDS");
}

/** Stream FETCH512 batches; the caller retains its transaction until positive rollback. */
export async function fetchFingerprintWindow(client, rawConfiguration, consume) {
  assert.equal(require("pg/package.json").version, "8.23.1", "NATIVE_FINGERPRINT_DRIVER_VERSION");
  assert.equal(client.pipeline, false, "NATIVE_FINGERPRINT_SERIAL_CLIENT_REQUIRED");
  assert.equal(typeof consume, "function");
  const configuration = configurationSchema.parse(rawConfiguration);
  assert.ok(
    configuration.text.startsWith(`DECLARE "${configuration.cursor}" NO SCROLL CURSOR FOR SELECT `),
    "NATIVE_FINGERPRINT_DECLARE_SCOPE",
  );
  const fetches = Math.ceil(configuration.expectedRows / pageSize) + 1;
  const counts = new Map();
  let buffered = [];
  let previousResult;
  let rowFailure;
  let rowFailed = false;
  let observedRows = 0;

  function flush() {
    if (buffered.length === 0 || rowFailed) {
      return;
    }

    const batch = buffered;
    buffered = [];
    consume(batch);
  }

  function onRow(row, result) {
    if (rowFailed) {
      return;
    }

    try {
      if (previousResult !== result) {
        flush();
        previousResult = result;
        assert.ok(counts.size < fetches, "NATIVE_FINGERPRINT_FETCH_RESULT_BOUND");
      }

      const count = (counts.get(result) ?? 0) + 1;
      assert.ok(count <= pageSize, "NATIVE_FINGERPRINT_FETCH_ROW_BOUND");
      counts.set(result, count);
      observedRows += 1;
      assert.ok(observedRows <= configuration.expectedRows, "NATIVE_FINGERPRINT_ROW_COUNT");
      buffered.push(row);
      if (buffered.length === pageSize) {
        flush();
      }
    } catch (error) {
      rowFailed = true;
      rowFailure = error;
      buffered = [];
    }
  }

  let query;
  try {
    const results = await new Promise((resolve, reject) => {
      query = new FingerprintWindowQuery(configuration, (error, result) => {
        if (error) {
          reject(error);
          return;
        }

        resolve(result);
      });
      query.on("row", onRow);
      try {
        client.query(query);
      } catch (error) {
        reject(error);
      }
    });
    // Validation failure still observes the original query through its final ReadyForQuery.
    if (rowFailed) {
      throw rowFailure;
    }

    flush();
    assert.equal(Array.isArray(results), true, "NATIVE_FINGERPRINT_RESULT_BATCH");
    assert.equal(results.length, fetches + 2, "NATIVE_FINGERPRINT_RESULT_COUNT");
    assertEmptyCommand(results[0], "DECLARE");
    assertEmptyCommand(results.at(-1), "ROLLBACK");

    for (let index = 0; index < fetches; index += 1) {
      const result = results[index + 1];
      const expected = Math.min(
        pageSize,
        Math.max(0, configuration.expectedRows - index * pageSize),
      );
      assert.equal(result?.command, "FETCH", "NATIVE_FINGERPRINT_FETCH_ACK");
      assert.equal(result.rowCount, expected, "NATIVE_FINGERPRINT_FETCH_COUNT");
      assert.equal(counts.get(result) ?? 0, expected, "NATIVE_FINGERPRINT_FETCH_EVENTS");
      assert.deepEqual(result.rows, [], "NATIVE_FINGERPRINT_DRIVER_ROW_ACCUMULATION");
      assert.deepEqual(
        result.fields.map((field) => [field.name, field.dataTypeID, field.format]),
        expectedFields,
        "NATIVE_FINGERPRINT_FETCH_FIELDS",
      );
    }

    assert.equal(observedRows, configuration.expectedRows, "NATIVE_FINGERPRINT_SHORT_WINDOW");
    return { rows: observedRows, rollbackConfirmed: true };
  } finally {
    query?.off("row", onRow);
    buffered = [];
    counts.clear();
  }
}
