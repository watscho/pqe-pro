import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { setTimeout } from "node:timers/promises";
import { applicationCoreOptions, applicationFixture } from "./application-fixture.ts";
import { rawHttps, partialRequest } from "./http-client.ts";

const metricsSchema = z.object({
  resources: z.object({
    preparations: z.number(),
    owned: z.number(),
    memoryBytes: z.number(),
    quarantine: z.number(),
    postgres: z.object({ active: z.number(), debt: z.number() }),
    physical: z.object({ active: z.number(), debt: z.number() }),
  }),
});
const problemSchema = z.strictObject({
  type: z.literal("about:blank"),
  title: z.string().max(64),
  status: z.number().int(),
  code: z.string().max(64),
  requestId: z.uuid(),
});

void test(
  "compiled HTTPS boundary rejects before source work and bounds incomplete preparation bodies",
  { timeout: 30000 },
  async () => {
    const fixture = await applicationFixture("pg17", applicationCoreOptions);
    const partials: Awaited<ReturnType<typeof partialRequest>>[] = [];
    try {
      const worker = await fixture.launch();
      const authorization = await fixture.token(2);
      const envelope = {
        protocolVersion: 1,
        query: "work-items.list.v1",
        input: { boardId: "board-2", pageSize: 18 },
        defer: [],
      };
      const metrics = async () =>
        metricsSchema.parse(
          await fixture.call(
            worker.origin,
            "/metrics",
            undefined,
            `Bearer ${worker.metricsCredential}`,
          ),
        );
      const before = await fixture.operationCount(worker.binding.generation);
      const cases = [
        { body: "{", status: 400, code: "INVALID_REQUEST" },
        { body: '{"protocolVersion":1,"protocolVersion":1}', status: 400, code: "INVALID_REQUEST" },
        {
          body: JSON.stringify({ ...envelope, protocolVersion: 2 }),
          status: 400,
          code: "UNSUPPORTED_PROTOCOL",
        },
        {
          body: JSON.stringify({ ...envelope, query: "absent.list.v1" }),
          status: 404,
          code: "QUERY_NOT_FOUND",
        },
        {
          body: JSON.stringify({ ...envelope, input: { boardId: "board-2", pageSize: "18" } }),
          status: 400,
          code: "INVALID_REQUEST",
        },
        {
          body: JSON.stringify({ ...envelope, defer: ["absent"] }),
          status: 400,
          code: "INVALID_REQUEST",
        },
        {
          body: JSON.stringify(envelope),
          headers: { authorization: "Bearer invalid" },
          status: 401,
          code: "UNAUTHENTICATED",
        },
        {
          body: JSON.stringify(envelope),
          headers: { accept: "application/json;q=0, */*;q=1" },
          status: 406,
          code: "NOT_ACCEPTABLE",
        },
        {
          body: JSON.stringify(envelope),
          headers: { "content-type": "text/plain" },
          status: 415,
          code: "UNSUPPORTED_MEDIA_TYPE",
        },
        { body: "x".repeat(17000), status: 413, code: "REQUEST_TOO_LARGE" },
      ];
      for (const row of cases) {
        const result = await rawHttps(worker.origin, "/v1/query/json", fixture.ca, {
          body: row.body,
          headers: { authorization, ...row.headers },
        });
        const problem = problemSchema.parse(result.body);
        assert.equal(result.status, row.status);
        assert.equal(problem.status, row.status);
        assert.equal(problem.code, row.code);
        assert.equal(result.headers["content-type"], "application/problem+json");
        assert.equal(result.headers["x-pqe-request-id"], problem.requestId);
        if (row.status === 401) {
          assert.equal(result.headers["www-authenticate"], "Bearer");
        }
      }
      assert.equal(
        await fixture.operationCount(worker.binding.generation),
        before,
        "Invalid envelope/identity/headers must not create a durable source intent",
      );

      const connections = await Promise.allSettled(
        Array.from({ length: 32 }, async () => {
          const request = await partialRequest(worker.origin, fixture.ca);
          partials.push(request);
        }),
      );
      for (const connection of connections) {
        assert.equal(
          connection.status,
          "fulfilled",
          "Every owned TLS connection must finish its handshake",
        );
      }
      for (const request of partials) {
        request.send();
      }
      let saturated = false;
      for (let observation = 0; observation < 20; observation++) {
        if ((await metrics()).resources.preparations === 32) {
          saturated = true;
          break;
        }
        await setTimeout(2);
      }
      assert.equal(
        saturated,
        true,
        "The predeclared 32 preparation slots must be held by incomplete bodies",
      );
      const overload = await rawHttps(worker.origin, "/v1/query/json", fixture.ca, {
        body: JSON.stringify(envelope),
        headers: { authorization },
      });
      assert.equal(overload.status, 503);
      assert.equal(problemSchema.parse(overload.body).code, "OVERLOADED");
      assert.equal(
        await fixture.operationCount(worker.binding.generation),
        before,
        "Saturation rejection must precede identity/authorization/source I/O",
      );
      await Promise.all(partials.map((request) => request.close()));
      for (
        let observation = 0;
        observation < 100 && (await metrics()).resources.owned;
        observation++
      ) {
        await setTimeout(5);
      }
      const final = (await metrics()).resources;
      assert.deepEqual(final, {
        preparations: 0,
        owned: 0,
        memoryBytes: 0,
        quarantine: 0,
        postgres: { active: 0, debt: 0 },
        physical: { active: 0, debt: 0 },
      });
      process.stdout.write(
        JSON.stringify({
          negatives: cases.length,
          preparations: 32,
          overload: "before durable source intent",
          final,
        }) + "\n",
      );
    } finally {
      await Promise.all(partials.map((request) => request.close()));
      await fixture.close();
    }
  },
);
