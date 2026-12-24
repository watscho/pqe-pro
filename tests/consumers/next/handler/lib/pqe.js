import { defineQuery } from "@pqe-pro/core";
import { sharedPqe } from "@pqe-pro/next";
import { createPqe } from "@pqe-pro/node";
import { cookies } from "next/headers";
import { z } from "zod";
import { contract } from "./contract.js";

const version = "one";

/** What the test reads through its own route. Every copy of this module counts here. */
export const seen = (globalThis.testSeen ??= {
  copies: 0,
  created: 0,
  closed: 0,
  running: 0,
  cancelled: 0,
  terminals: [],
});
seen.copies++;

/** The user from the request context of Next.js, as sign-in libraries read it. */
export async function currentUser() {
  const user = (await cookies()).get("user")?.value;
  return user === undefined
    ? null
    : { tenantId: "private-tenant", principalId: user, authScopeVersion: "1", context: null };
}

const group = (delayOf) => ({
  source: "timer",
  async load({ input, ids }, context) {
    await context.call("timer", delayOf(input), z.null());
    const text = `${version} for ${(await currentUser())?.principalId}`;
    return ids.map((id) => ({ id, result: { status: "ready", value: { text } } }));
  },
});
const board = defineQuery({
  contract,
  identityContext: z.null(),
  authorizationOutput: z.null(),
  authorize: async () => null,
  root: {
    source: "timer",
    async load(_input, context) {
      await context.call("timer", 1, z.null());
      return {
        items: [{ id: "1", owner: context.identity.principalId }],
        pageInfo: { endCursor: null, hasNextPage: false },
      };
    },
  },
  groups: { fast: group(() => 5), slow: group((input) => input.slowMs) },
});

const timer = {
  id: "timer",
  kind: "http",
  capacityScope: "local_io",
  capacity: 8,
  rootReserve: 1,
  maxQueuedTasks: 32,
  maxBatchSize: 50,
  maxDurationMs: 1500,
  async verify() {
    if (process.env.TEST_FAIL_FIRST_START && seen.created === 1) {
      throw new Error("SERVICE_NOT_READY");
    }
  },
  close() {
    seen.closed++;
  },
  start(ms) {
    seen.running++;
    const done = Promise.withResolvers();
    const timeout = setTimeout(done.resolve, ms);
    const ended = done.promise.then(() => {
      seen.running--;
    });
    return {
      result: ended.then(() => null),
      settled: ended.then(() => ({ state: "settled", unknownRemoteOutcomes: 0 })),
      cancel() {
        clearTimeout(timeout);
        seen.cancelled++;
        done.resolve();
      },
    };
  },
};

export const pqe = sharedPqe(() => {
  seen.created++;
  process.stdout.write("[test] pqe created\n");
  return createPqe({
    queries: [board],
    sources: () => [timer],
    memoryBytes: 256 * 1024 * 1024,
    identity: (_request) => currentUser(),
    telemetry: {
      emit() {},
      terminal: ({ transport, logical, cleanup }) =>
        seen.terminals.push(`${transport} ${logical} ${cleanup}`),
    },
  });
});
