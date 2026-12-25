import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import type { SourceAdapter } from "../src/execution/application/generic-contracts.ts";
import { PhysicalOperations } from "../src/execution/application/physical-operations.ts";
import type { SourceHost } from "../src/execution/application/source-settings.ts";
import { systemClock } from "../src/execution/infrastructure/clock.ts";
import { processAuthority } from "../src/execution/presentation/node/create-pqe.ts";
import { GrpcSource } from "../src/exports/grpc.ts";
import {
  GraphqlSource,
  HttpSource,
  httpSourceConfigSchema,
  RestSource,
} from "../src/exports/http.ts";
import { MongodbSource } from "../src/exports/mongodb.ts";
import { MysqlSource } from "../src/exports/mysql.ts";
import { PostgresSource } from "../src/exports/postgres.ts";
import { RedisSource } from "../src/exports/redis.ts";

const generation = randomUUID();
const host: SourceHost = {
  clock: systemClock,
  generation,
  authority: processAuthority(generation),
};
const ca = "test certificate authority ".repeat(4);
const password = randomBytes(16).toString("hex");
const id = "shop";
type Settings = Readonly<Record<string, unknown>>;
interface Kind {
  /** Everything a host has to say: the address, the credentials and the proofs. */
  readonly needed: Settings;
  readonly capacity: number;
  /** Services may take longer than databases. */
  readonly longestMs: number;
  readonly create: (settings: Settings) => SourceAdapter;
}
// The tests also pass incomplete settings, as a plain JavaScript host can.
const kinds = {
  rest: {
    needed: { id, url: "https://shop.example", routes: { list: "GET /products" } },
    capacity: 8,
    longestMs: 20_000,
    create: (settings) => new RestSource(settings as never, host),
  },
  graphql: {
    needed: { id, url: "https://shop.example/graphql", operations: { list: "{ products }" } },
    capacity: 8,
    longestMs: 20_000,
    create: (settings) => new GraphqlSource(settings as never, host),
  },
  http: {
    needed: { id, endpoint: "https://shop.example/batch", ca, token: "t".repeat(32) },
    capacity: 8,
    longestMs: 20_000,
    create: (settings) => new HttpSource(settings as never, host),
  },
  grpc: {
    needed: { id, endpoint: "https://shop.example", ca },
    capacity: 6,
    longestMs: 20_000,
    create: (settings) => new GrpcSource(settings as never, []),
  },
  redis: {
    needed: {
      id,
      host: "127.0.0.1",
      servername: "cache.example",
      ca,
      tenants: [{ tenantId: "acme", namespace: "acme", username: "acme", password }],
    },
    capacity: 6,
    longestMs: 1500,
    create: (settings) =>
      new RedisSource(settings as never, [{ id: "name", command: "GET", key: "name" }]),
  },
  mysql: {
    needed: {
      id,
      serverId: randomUUID(),
      host: "db.example",
      ca,
      tenants: [{ tenantId: "acme", user: "acme", database: "acme", password }],
    },
    capacity: 6,
    longestMs: 1500,
    create: (settings) => new MysqlSource(settings as never, []),
  },
  mongodb: {
    needed: {
      id,
      hosts: ["db.example"],
      tenants: [{ tenantId: "acme", user: "acme", database: "acme", password }],
    },
    capacity: 6,
    longestMs: 1500,
    create: (settings) => new MongodbSource(settings as never, []),
  },
  postgres: {
    needed: {
      id,
      serverId: randomUUID(),
      host: "db.example",
      database: "shop",
      user: "reader",
      password,
      ca,
      expectedMajor: 18,
      rlsRelations: ["shop.products"],
    },
    capacity: 6,
    longestMs: 1500,
    create: (settings) => new PostgresSource(settings as never, [], host),
  },
} satisfies Readonly<Record<string, Kind>>;
const sizes = (source: SourceAdapter) => ({
  capacity: source.capacity,
  rootReserve: source.rootReserve,
  maxQueuedTasks: source.maxQueuedTasks,
  maxDurationMs: source.maxDurationMs,
  failureScope: source.failureScope,
  optionalAdmission: source.optionalAdmission,
  breaker: source.breaker,
});

for (const [name, { needed, capacity, longestMs, create }] of Object.entries(kinds)) {
  void test(`${name}: only the address, credentials and proofs are required`, () => {
    assert.deepEqual(sizes(create(needed)), {
      capacity,
      rootReserve: Math.floor(capacity / 4),
      maxQueuedTasks: 32,
      maxDurationMs: 1500,
      failureScope: "engine",
      optionalAdmission: "queue",
      breaker: undefined,
    });
    for (const field of Object.keys(needed)) {
      const rest = Object.fromEntries(Object.entries(needed).filter(([key]) => key !== field));
      assert.throws(() => create(rest), new RegExp(field, "u"), field);
    }
  });

  void test(`${name}: every setting wins over the profile, and no default widens a limit`, () => {
    const scarce = {
      capacity: 2,
      rootReserve: 0,
      maxQueuedTasks: 0,
      maxDurationMs: 1500,
      failureScope: "source",
      optionalAdmission: "reject_if_busy",
      breaker: { samples: 20, failureRatio: 0.5, cooldownMs: 5000 },
    };
    assert.deepEqual(sizes(create({ ...needed, profile: "scarce" })), scarce);
    const chosen = {
      capacity: 3,
      rootReserve: 1,
      maxQueuedTasks: 5,
      maxDurationMs: 900,
      failureScope: "engine",
      optionalAdmission: "queue",
      breaker: { samples: 5, failureRatio: 1, cooldownMs: 100 },
    };
    for (const profile of ["standard", "scarce", undefined]) {
      assert.deepEqual(sizes(create({ ...needed, ...chosen, profile })), chosen);
    }
    // An absent setting written as `undefined` is still absent, and one slot has no reserve.
    assert.equal(create({ ...needed, capacity: undefined }).capacity, capacity);
    assert.equal(create({ ...needed, capacity: 1 }).rootReserve, 0);
    assert.equal(create({ ...needed, maxDurationMs: longestMs }).maxDurationMs, longestMs);
    for (const wrong of [
      { profile: "fast" },
      { capacity: 33 },
      { capacity: 0 },
      { maxDurationMs: longestMs + 1 },
      { maxQueuedTasks: 129 },
      { breaker: { samples: 0, failureRatio: 0.5, cooldownMs: 1 } },
      { unknown: true },
    ]) {
      assert.throws(() => create({ ...needed, ...wrong }), JSON.stringify(wrong));
    }
  });
}

void test("without the host of createPqe the caller names the generation, as before", () => {
  const http = { ...kinds.http.needed, generation };
  assert.equal(new HttpSource(http, systemClock).capacityScope, "local_io");
  assert.throws(() => new HttpSource(kinds.http.needed, systemClock), /generation/u);
  const physical = new PhysicalOperations(host.authority, host.clock, generation);
  const postgres = { ...kinds.postgres.needed, generation };
  assert.equal(new PostgresSource(postgres as never, [], physical).id, id);
  assert.throws(
    () => new PostgresSource(kinds.postgres.needed as never, [], physical),
    /generation/u,
  );
});

void test("an HTTP provider with proven settlement keeps the bound of its contract", () => {
  const remote = {
    ...kinds.http.needed,
    capacityScope: "local_and_remote",
    providerId: randomUUID(),
    conformanceDigest: "a".repeat(64),
    remoteDurationMs: 1000,
    guardMs: 100,
  };
  const duration = (maxDurationMs: number) => kinds.http.create({ ...remote, maxDurationMs });
  assert.equal(duration(1500).maxDurationMs, 1500);
  assert.throws(() => duration(1501), /maxDurationMs/u);
});

void test("the exported schemas still demand a complete configuration", () => {
  assert.equal(httpSourceConfigSchema.safeParse(kinds.http.needed).success, false);
});
