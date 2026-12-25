// The parts of the MongoDB source that need no server: sign-in, registered queries and values.
import assert from "node:assert/strict";
import test from "node:test";
import { Binary, Decimal128, Long, ObjectId, Timestamp, UUID } from "bson";
import { SourceFailure } from "../src/execution/application/source-failure.ts";
import {
  CompiledQuery,
  param,
  type MongodbVariant,
} from "../src/execution/infrastructure/mongodb/query.ts";
import { ScramAccount } from "../src/execution/infrastructure/mongodb/scram.ts";
import { plainValue, typed } from "../src/execution/infrastructure/mongodb/values.ts";

const any = { parse: (value: unknown) => value };
const base = {
  id: "prices",
  collection: "prices",
  parameters: { parse: (value: unknown) => value as Record<string, unknown> },
  row: any,
  maxRows: 2,
  maxBytes: 1024,
};
const compile = (query: object) => new CompiledQuery({ ...base, ...query } as MongodbVariant);
const same = (name: string) => name;
const reason = (pattern: RegExp) => (error: unknown) =>
  error instanceof SourceFailure &&
  error.code === "INVALID_RESULT" &&
  error.cause instanceof Error &&
  pattern.test(error.cause.message);

void test("SCRAM-SHA-256 follows the example of RFC 7677 and checks the server", async () => {
  const account = new ScramAccount("user", "pencil");
  const exchange = account.begin("rOprNGfwEbeRWgbNEkqO");
  assert.equal(exchange.first, "n,,n=user,r=rOprNGfwEbeRWgbNEkqO");
  const nonce = "rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0";
  const proof = await exchange.prove(`r=${nonce},s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096`);
  assert.equal(proof?.final, `c=biws,r=${nonce},p=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=`);
  assert.equal(proof.confirms("v=6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4="), true);
  for (const wrong of ["v=7rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=", "v=", "e=other-error"]) {
    assert.equal(proof.confirms(wrong), false, wrong);
  }
  for (const answer of [
    "r=another,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096",
    "r=rOprNGfwEbeRWgbNEkqO,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096",
    `r=${nonce},s=W22ZaJ0SNY7soEsUEjb6gQ==,i=1000`,
    `r=${nonce},s=W22ZaJ0SNY7soEsUEjb6gQ==,i=9999999`,
    "",
  ]) {
    assert.equal(await exchange.prove(answer), undefined, answer);
  }
  assert.match(new ScramAccount("a=b,c", "x").begin("n").first, /^n,,n=a=3Db=2Cc,r=n$/u);
});

void test("a query takes values only at its marked places and as data", () => {
  const id = "65a1b2c3d4e5f60718293a4b";
  const query = compile({
    find: {
      productId: { $in: param("ids", "objectId") },
      $or: [{ name: param("text") }, { $expr: { $eq: ["$owner", param("text")] } }],
      since: { $gte: param("since", "date") },
    },
    project: { name: 1, label: param("text"), parts: { $elemMatch: { name: param("text") } } },
    sort: { name: 1 },
  });
  const values = { ids: [id], text: "$secret", since: "2026-01-02T03:04:05Z" };
  assert.deepEqual(query.command(values, same), {
    find: "prices",
    filter: {
      productId: { $in: [new ObjectId(id)] },
      $or: [{ name: "$secret" }, { $expr: { $eq: ["$owner", { $literal: "$secret" }] } }],
      since: { $gte: new Date("2026-01-02T03:04:05Z") },
    },
    projection: {
      name: 1,
      label: { $literal: "$secret" },
      parts: { $elemMatch: { name: "$secret" } },
    },
    sort: { name: 1 },
    limit: 3,
    batchSize: 4,
  });
  assert.throws(
    () => query.command({ ids: [id], text: "x" }, same),
    reason(/^MONGODB_PARAMETER_MISSING: prices since$/u),
  );
  assert.throws(
    () => query.command({ ...values, tenant: "other" }, same),
    reason(/^MONGODB_PARAMETER_UNUSED: prices$/u),
  );
  assert.throws(
    () => query.command({ ...values, ids: [id, "x"] }, same),
    reason(/^MONGODB_PARAMETER_INVALID: prices ids$/u),
  );
});

void test("an aggregation is bounded and reads every collection through the view of its tenant", () => {
  const from = "stock";
  const query = compile({
    aggregate: [
      { $match: { a: param("a") } },
      { $lookup: { from, let: { a: "$a" }, pipeline: [{ $match: { b: param("a") } }], as: "s" } },
      { $unionWith: { coll: "old", pipeline: [{ $limit: param("n") }] } },
      { $unionWith: "older" },
      { $graphLookup: { from: "tree", startWith: param("a"), as: "t" } },
      {
        $facet: { x: [{ $lookup: { from: "deep", localField: "a", foreignField: "a", as: "d" } }] },
      },
      { $set: { fixed: { $literal: param("a") } } },
    ],
  });
  assert.deepEqual([...query.collections], ["prices", from, "old", "older", "tree", "deep"]);
  assert.deepEqual(
    query.command({ a: "$x", n: 5 }, (name) => `${name}_acme`),
    {
      aggregate: "prices_acme",
      pipeline: [
        { $match: { a: "$x" } },
        {
          $lookup: {
            from: "stock_acme",
            let: { a: "$a" },
            pipeline: [{ $match: { b: "$x" } }],
            as: "s",
          },
        },
        { $unionWith: { coll: "old_acme", pipeline: [{ $limit: 5 }] } },
        { $unionWith: "older_acme" },
        { $graphLookup: { from: "tree_acme", startWith: { $literal: "$x" }, as: "t" } },
        {
          $facet: {
            x: [{ $lookup: { from: "deep_acme", localField: "a", foreignField: "a", as: "d" } }],
          },
        },
        { $set: { fixed: { $literal: "$x" } } },
        { $limit: 3 },
      ],
      cursor: { batchSize: 4 },
    },
  );
});

void test("queries that write, run JavaScript or leave the registered form stop the start", () => {
  const nested = (depth: number): object => (depth === 0 ? {} : { a: nested(depth - 1) });
  const body = "function () {}";
  for (const [query, pattern] of [
    [{ aggregate: [{ $out: "x" }] }, /prices \$out$/u],
    [{ aggregate: [{ $merge: { into: "x" } }] }, /\$merge$/u],
    [{ aggregate: [{ $facet: { a: [{ $merge: "x" }] } }] }, /\$merge$/u],
    [{ aggregate: [{ $lookup: { from: "a", pipeline: [{ $out: "x" }] } }] }, /\$out$/u],
    [{ aggregate: [{ $changeStream: {} }] }, /\$changeStream$/u],
    [{ aggregate: [{ $currentOp: {} }] }, /\$currentOp$/u],
    [{ aggregate: [{ $match: { $where: body } }] }, /\$where$/u],
    [{ find: { $or: [{ $where: body }] } }, /\$where$/u],
    [{ find: {}, project: { a: { $function: { body } } } }, /\$function$/u],
    [{ aggregate: [{ $group: { _id: 1, a: { $accumulator: {} } } }] }, /\$accumulator$/u],
    [{ aggregate: [{ $match: {}, $limit: 1 }] }, /exactly one operator/u],
    [{ aggregate: [{ $unwind: param("a") }] }, /parameter a here/u],
    [{ aggregate: [{ $lookup: { from: param("a"), as: "b" } }] }, /name of a collection/u],
    [{ aggregate: [{ $lookup: { from: { db: "other", coll: "a" } } }] }, /name of a collection/u],
    [{ aggregate: Array.from({ length: 33 }, () => ({ $limit: 1 })) }, /at most 32 stages/u],
    [{ collection: "system.users", find: {} }, /name of a collection/u],
    [{ find: { a: undefined } }, /type undefined/u],
    [{ find: { a: param("a"), b: param("a", "date") } }, /parameter a here/u],
    [{ find: nested(40) }, /too deeply/u],
    [{ find: { a: "x".repeat(17000) } }, /above 16384 bytes/u],
  ] as const) {
    assert.throws(() => compile(query), pattern, JSON.stringify(query).slice(0, 80));
  }
  assert.throws(() => param("a.b"), /INVALID_MONGODB_PARAMETER/u);
});

void test("typed parameters accept only the form of their type", () => {
  assert.deepEqual(typed("9007199254740993", "long"), 9007199254740993n);
  assert.deepEqual(typed("0.10", "decimal"), Decimal128.fromString("0.10"));
  const uuid = "0e6f7ab0-6b1c-4f7e-9d3a-2f2f4a1b5c6d";
  assert.deepEqual(typed(uuid, "uuid"), new UUID(uuid));
  assert.equal(typed(null, "date"), null);
  for (const [value, type] of [
    ["9223372036854775808", "long"],
    ["1.5", "long"],
    ["1".repeat(35), "decimal"],
    ["NaN", "decimal"],
    ["2026-13-01", "date"],
    ["2026-02-30", "date"],
    ["1 January 2026", "date"],
    ["65a1", "objectId"],
    ["65a1", "uuid"],
    [Number.NaN, undefined],
  ] as const) {
    assert.equal(typed(value, type), undefined, String(value));
  }
});

void test("values become plain JSON, exactly or not at all", () => {
  const id = new ObjectId();
  const uuid = new UUID();
  const date = new Date(0);
  const decimals = ["1000", "0.10", "-1E+3", "1.23E+1", "1.5E-8", "0E+3"].map((text) =>
    Decimal128.fromString(text),
  );
  assert.deepEqual(
    plainValue({
      id,
      uuid,
      date,
      long: 2n ** 60n,
      list: [null, 1.5, true],
      decimals,
      none: undefined,
    }),
    {
      id: id.toHexString(),
      uuid: uuid.toString(),
      date: "1970-01-01T00:00:00.000Z",
      long: "1152921504606846976",
      list: [null, 1.5, true],
      decimals: ["1000", "0.10", "-1000", "12.3", "0.000000015", "0"],
      none: null,
    },
  );
  for (const [value, name] of [
    [new Binary(Buffer.from("x")), "Binary"],
    [Number.NaN, "number"],
    [new Date(Number.NaN), "Date"],
    [Decimal128.fromString("NaN"), "Decimal128"],
    [Decimal128.fromString("1E+6000"), "Decimal128"],
    [new Timestamp(Long.fromNumber(1)), "Timestamp"],
    [/x/u, "RegExp"],
  ] as const) {
    assert.throws(
      () => plainValue({ value }),
      reason(new RegExp(`^MONGODB_VALUE_UNSUPPORTED: ${name}$`, "u")),
      name,
    );
  }
});
