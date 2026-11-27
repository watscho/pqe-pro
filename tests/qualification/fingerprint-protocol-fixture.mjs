import assert from "node:assert/strict";

export const fingerprintFields = [
  { name: "row_hash", dataTypeID: 25, format: "text" },
  { name: "cursor_key", dataTypeID: 114, format: "text" },
  { name: "tuple_id", dataTypeID: 25, format: "text" },
];

/** Drive the installed pg Query parser through its submitted extended-protocol messages. */
export async function submitFingerprintQuery(query, execute, options = {}) {
  const commands = [];
  const messages = [];
  let parsed;
  let bound;
  const connection = {
    parsedStatements: {},
    submittedNamedStatements: {},
    stream: {
      cork() {
        messages.push("cork");
      },
      uncork() {
        messages.push("uncork");
      },
    },
    parse(value) {
      parsed = value.text;
      messages.push("parse");
    },
    bind(value) {
      bound = value.values;
      if (value.valueMapper) {
        value.values.forEach((item) => value.valueMapper(item));
      }
      messages.push("bind");
    },
    describe(value) {
      assert.deepEqual(value, { type: "P", name: "" });
      messages.push("describe");
    },
    execute(value) {
      assert.deepEqual(value, { portal: "", rows: 0 });
      commands.push({ text: parsed, values: bound });
      messages.push("execute");
    },
    sync() {
      messages.push("sync");
    },
  };
  options.inspectConnection?.(connection);

  try {
    const error = query.submit(connection);
    if (error) {
      throw error;
    }
    assert.equal(messages.filter((message) => message === "sync").length, 1);
    assert.deepEqual(messages.slice(-2), ["sync", "uncork"]);
    options.submitted?.({ commands, messages, query, connection });

    for (const request of commands) {
      const response = await execute(request);
      const fetch = request.text.startsWith("FETCH ");
      if (fetch) {
        const extra = [...new Set(response.rows.flatMap((row) => Object.keys(row)))].filter(
          (name) => !fingerprintFields.some((field) => field.name === name),
        );
        const fields = response.fields ?? [
          ...fingerprintFields,
          ...extra.map((name) => ({ name, dataTypeID: 25, format: "text" })),
        ];
        query.handleRowDescription({ fields });
        for (const row of response.rows) {
          query.handleDataRow({
            fields: fields.map((field) =>
              field.name === "cursor_key" ? JSON.stringify(row.cursor_key) : row[field.name],
            ),
          });
        }
      }
      const command = response.command ?? (fetch ? "FETCH" : "DECLARE");
      const count = response.rowCount ?? (fetch ? response.rows.length : null);
      query.handleCommandComplete(
        { text: count === null ? command : `${command} ${count}` },
        connection,
      );
      if (!fetch) {
        query._result.rows = response.rows;
      }
    }
    options.beforeReady?.(query, connection);
    query.handleReadyForQuery(connection);
  } catch (error) {
    query.handleError(error, connection);
  }
}
