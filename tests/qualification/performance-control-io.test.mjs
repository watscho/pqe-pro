import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as observationBarrier } from "node:timers/promises";
import {
  observeControlIo,
  controlIoObservationSchema,
} from "../pro/performance/control-io-observation.ts";

const serverId = "9f66be2f-dc43-400b-9f05-e8fa4fea0a3a";

function observation() {
  return {
    identity: {
      serverId,
      versionNum: 170011,
      postmasterStartedAt: "2026-10-31T02:36:18.777183+00:00",
    },
    activity: [
      {
        pid: 123,
        application: "pqe.pro.control",
        role: "pqe_control_writer_1",
        state: "active",
        waitType: "IO",
        waitEvent: "WalSync",
        queryAgeMs: 111,
        transactionAgeMs: 112,
        blockers: [],
        operation: "settle",
      },
    ],
    position: {
      insertLsn: "1/FE1230",
      writeLsn: "1/FE1200",
      flushLsn: "1/FE1100",
      walFile: "000000010000000100000000",
      segmentBytes: "16777216",
    },
    wal: {
      records: "9007199254740993",
      fullPageImages: "100",
      bytes: "4457852794",
      buffersFull: "5",
      writes: "200",
      syncs: "190",
      writeTimeMs: 12.5,
      syncTimeMs: 100.1,
      statsReset: "2026-10-31T02:36:18.777183Z",
    },
    checkpoint: {
      timed: "10",
      requested: "0",
      buffersWritten: "1234",
      writeTimeMs: 10000,
      syncTimeMs: 12.5,
      statsReset: null,
    },
    clientRelation: {
      timingEnabled: true,
      reads: "9007199254740993",
      writes: "200",
      extends: "1234",
      evictions: "500",
      readTimeMs: 12.5,
      writeTimeMs: 3.25,
      extendTimeMs: 200.75,
      statsReset: "2026-10-31T02:36:18.777183Z",
    },
  };
}

function fixture(raw = observation()) {
  const calls = [];
  const records = [];
  const client = {
    async query(configuration) {
      calls.push(configuration);
      return { command: "SELECT", rowCount: 1, rows: [{ observation: raw }] };
    },
  };
  const input = {
    client,
    expectedServerId: serverId,
    sequence: 1,
    append: async (record) => {
      records.push(record);
    },
  };

  return { input, calls, records };
}

test("control IO records preserve exact counters and independent statistics markers", async () => {
  const value = fixture();
  const times = [10, 17.5];
  const activity = await observeControlIo({ ...value.input, now: () => times.shift() });
  const record = value.records[0];

  assert.equal(value.calls.length, 1);
  assert.equal(record.elapsedMs, 7.5);
  assert.equal(record.observation.wal.records, "9007199254740993");
  assert.equal(record.observation.checkpoint.statsReset, null);
  assert.equal(record.observation.clientRelation.reads, "9007199254740993");
  assert.equal(record.observation.clientRelation.extendTimeMs, 200.75);
  assert.deepEqual(activity, record.observation.activity);
  assert.ok(Buffer.byteLength(JSON.stringify(record)) <= 16384);
});

test("reusing the prepared plan reads new counters without retaining a previous result", async () => {
  const raw = observation();
  const value = fixture(raw);
  await observeControlIo(value.input);
  raw.wal.records = "9007199254740994";
  raw.wal.statsReset = null;
  raw.position.flushLsn = "1/FF0000";
  raw.clientRelation.extends = "1235";
  raw.clientRelation.extendTimeMs = 450.75;
  raw.clientRelation.statsReset = null;
  await observeControlIo({ ...value.input, sequence: 2 });

  assert.equal(value.calls.length, 2);
  assert.equal(value.calls[0].name, "pqe_control_io_observation_v3");
  assert.equal(value.calls[0].name, value.calls[1].name);
  assert.equal(value.calls[0].text, value.calls[1].text);
  assert.equal(value.records[0].observation.wal.records, "9007199254740993");
  assert.equal(value.records[1].observation.wal.records, "9007199254740994");
  assert.equal(value.records[1].observation.wal.statsReset, null);
  assert.equal(value.records[1].observation.position.flushLsn, "1/FF0000");
  assert.equal(value.records[0].observation.clientRelation.extends, "1234");
  assert.equal(value.records[0].observation.clientRelation.extendTimeMs, 200.75);
  assert.equal(value.records[1].observation.clientRelation.extends, "1235");
  assert.equal(value.records[1].observation.clientRelation.extendTimeMs, 450.75);
  assert.equal(value.records[1].observation.clientRelation.statsReset, null);
});

test("published observations are deeply immutable and detached from the driver row", async () => {
  const raw = observation();
  const value = fixture(raw);
  await observeControlIo(value.input);
  raw.activity[0].blockers.push(456);
  raw.wal.bytes = "0";
  raw.clientRelation.extends = "0";

  assert.deepEqual(value.records[0].observation.activity[0].blockers, []);
  assert.equal(value.records[0].observation.wal.bytes, "4457852794");
  assert.equal(value.records[0].observation.clientRelation.extends, "1234");
  assert.throws(() => {
    value.records[0].observation.wal.bytes = "0";
  }, TypeError);
  assert.throws(() => {
    value.records[0].observation.clientRelation.extendTimeMs = 0;
  }, TypeError);
});

for (const [name, change] of [
  ["unknown snapshot field", (raw) => (raw.credential = "must not publish")],
  ["raw SQL field", (raw) => (raw.activity[0].query = "SELECT secret")],
  ["numeric counter coercion", (raw) => (raw.wal.bytes = 1)],
  ["negative counter", (raw) => (raw.wal.records = "-1")],
  ["fractional counter", (raw) => (raw.wal.records = "1.5")],
  ["noncanonical counter", (raw) => (raw.wal.records = "01")],
  ["exponent counter", (raw) => (raw.wal.records = "1e10")],
  ["oversized counter", (raw) => (raw.wal.records = "1".repeat(31))],
  ["invalid LSN", (raw) => (raw.position.insertLsn = "not-an-lsn")],
  ["path in WAL filename", (raw) => (raw.position.walFile = "../private")],
  ["foreign segment size", (raw) => (raw.position.segmentBytes = "33554432")],
  ["negative timing", (raw) => (raw.wal.syncTimeMs = -1)],
  ["infinite timing", (raw) => (raw.wal.syncTimeMs = Number.POSITIVE_INFINITY)],
  ["unavailable timing disguised as NaN", (raw) => (raw.wal.syncTimeMs = Number.NaN)],
  ["invalid reset marker", (raw) => (raw.wal.statsReset = "unknown")],
  ["missing relation counters", (raw) => delete raw.clientRelation],
  ["disabled relation timing", (raw) => (raw.clientRelation.timingEnabled = false)],
  ["unknown relation field", (raw) => (raw.clientRelation.filePath = "must not publish")],
  ["numeric relation counter coercion", (raw) => (raw.clientRelation.extends = 1)],
  ["null relation counter", (raw) => (raw.clientRelation.reads = null)],
  ["negative relation counter", (raw) => (raw.clientRelation.writes = "-1")],
  ["exponent relation counter", (raw) => (raw.clientRelation.evictions = "1e10")],
  ["oversized relation counter", (raw) => (raw.clientRelation.extends = "1".repeat(31))],
  ["negative relation timing", (raw) => (raw.clientRelation.readTimeMs = -1)],
  ["infinite relation timing", (raw) => (raw.clientRelation.writeTimeMs = Infinity)],
  ["unavailable relation timing", (raw) => (raw.clientRelation.extendTimeMs = NaN)],
  ["invalid relation reset marker", (raw) => (raw.clientRelation.statsReset = "unknown")],
  ["foreign control major", (raw) => (raw.identity.versionNum = 180006)],
  ["duplicate backend identity", (raw) => raw.activity.push({ ...raw.activity[0] })],
  [
    "oversized activity batch",
    (raw) => {
      raw.activity = Array.from({ length: 13 }, (_, index) => ({
        ...raw.activity[0],
        pid: index + 1,
      }));
    },
  ],
]) {
  test(`control IO rejects ${name} before publishing any snapshot`, async () => {
    const raw = observation();
    change(raw);
    const value = fixture(raw);

    await assert.rejects(observeControlIo(value.input));
    assert.deepEqual(value.records, []);
  });
}

test("control IO refuses a foreign physical server despite valid snapshot syntax", async () => {
  const raw = observation();
  raw.identity.serverId = "11111111-1111-4111-8111-111111111111";
  const value = fixture(raw);

  await assert.rejects(observeControlIo(value.input), (error) => {
    assert.equal(error.code, "ERR_ASSERTION");
    assert.match(error.message, /^CONTROL_IO_SERVER_CHANGED/u);
    assert.equal(error.actual, raw.identity.serverId);
    assert.equal(error.expected, serverId);
    return true;
  });
  assert.deepEqual(value.records, []);
});

test("control IO rejects invalid caller sequence before starting a database read", async () => {
  const value = fixture();

  await assert.rejects(observeControlIo({ ...value.input, sequence: 0 }));
  assert.equal(value.calls.length, 0);
  assert.deepEqual(value.records, []);
});

for (const [command, rowCount, rows] of [
  ["DELETE", 1, [{ observation: observation() }]],
  ["SELECT", 0, []],
  ["SELECT", 2, [{ observation: observation() }, { observation: observation() }]],
  ["SELECT", 1, []],
]) {
  test(`control IO refuses inconsistent ${command}/${rowCount}/${rows.length} query metadata`, async () => {
    const value = fixture();
    value.input.client.query = async () => ({ command, rowCount, rows });

    await assert.rejects(observeControlIo(value.input));
    assert.deepEqual(value.records, []);
  });
}

test("control IO retains the original read and publication promises without retry", async () => {
  let finishRead;
  let finishPublication;
  let reads = 0;
  let published = false;
  let complete = false;
  const original = new Promise((resolve) => {
    finishRead = resolve;
  });
  const publication = new Promise((resolve) => {
    finishPublication = resolve;
  });
  const value = fixture();
  const work = observeControlIo({
    ...value.input,
    client: {
      query: () => {
        reads++;
        return original;
      },
    },
    append: async () => {
      published = true;
      await publication;
    },
  }).then(() => {
    complete = true;
  });

  await observationBarrier();
  assert.equal(published, false);
  assert.equal(complete, false);
  finishRead({ command: "SELECT", rowCount: 1, rows: [{ observation: observation() }] });
  await observationBarrier();
  assert.equal(published, true);
  assert.equal(complete, false);
  finishPublication();
  await work;
  assert.equal(reads, 1);
});

test("control IO propagates original read and writer failures without another read", async () => {
  const failure = new Error("controlled original failure");
  const read = fixture();
  read.input.client.query = () => Promise.reject(failure);
  await assert.rejects(observeControlIo(read.input), (error) => error === failure);
  assert.deepEqual(read.records, []);

  const write = fixture();
  write.input.append = () => Promise.reject(failure);
  await assert.rejects(observeControlIo(write.input), (error) => error === failure);
  assert.equal(write.calls.length, 1);
});

test("control IO rejects a backwards observer clock without publishing invented timing", async () => {
  const value = fixture();
  const times = [20, 10];

  await assert.rejects(observeControlIo({ ...value.input, now: () => times.shift() }));
  assert.deepEqual(value.records, []);
});

test("the maximum backend batch remains byte bounded and schema-valid", async () => {
  const raw = observation();
  raw.activity = Array.from({ length: 12 }, (_, index) => ({
    ...raw.activity[0],
    pid: index + 1,
    waitType: "A".repeat(128),
    waitEvent: "B".repeat(128),
    blockers: Array.from({ length: 12 }, (_, blocker) => 2147483647 - blocker),
    queryAgeMs: Number.MAX_SAFE_INTEGER,
    transactionAgeMs: Number.MAX_SAFE_INTEGER,
  }));
  const value = fixture(raw);
  await observeControlIo(value.input);

  assert.equal(controlIoObservationSchema.parse(value.records[0].observation).activity.length, 12);
  assert.ok(Buffer.byteLength(JSON.stringify(value.records[0])) <= 16384);
});
