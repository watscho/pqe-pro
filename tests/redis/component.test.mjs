import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import test from "node:test";
import { fixture, start } from "./fixture.mjs";

const image =
  "redis:7.4-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe";
const digest = (value) => createHash("sha256").update(value).digest("hex");
function docker(args, input) {
  return execFileSync("docker", args, {
    input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 120000,
  }).trim();
}
test("Redis 7.4 TLS reads respect ACLs, tenant prefixes and missing values", async (t) => {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  const { directory, path, tenants, create } = await fixture(t);
  const seed = randomBytes(32).toString("hex");
  const config = [
    "port 0",
    "tls-port 6379",
    "tls-cert-file /fixture/server.crt",
    "tls-key-file /fixture/server.key",
    "tls-ca-cert-file /fixture/server.crt",
    "tls-auth-clients no",
    'save ""',
    "appendonly no",
    "user default off",
    "user seed on #" + digest(seed) + " ~* +set +hset +echo",
    ...tenants.map(
      (user) =>
        "user " +
        user.username +
        " on #" +
        digest(user.password) +
        " ~" +
        user.namespace +
        ":* +get +hmget",
    ),
  ];
  await writeFile(path("redis.conf"), config.join("\n") + "\n", { mode: 0o600 });
  const id = docker([
    "run",
    "--rm",
    "-d",
    "--user",
    process.getuid() + ":" + process.getgid(),
    "-v",
    directory + ":/fixture:ro",
    "-p",
    "127.0.0.1::6379",
    image,
    "redis-server",
    "/fixture/redis.conf",
  ]);
  try {
    const address = docker(["port", id, "6379/tcp"]);
    assert.match(address, /^127\.0\.0\.1:\d+$/u);
    const port = Number(address.split(":")[1]);
    const commands = [
      ["AUTH", "seed", seed],
      ["SET", "blue:name:1", "თბილისი"],
      ["SET", "green:name:1", "other"],
      ["HSET", "blue:stock", "1", "0", "2", ""],
      ["SET", "blue:name:big", "x".repeat(65536)],
    ];
    const payload = commands
      .map(
        (args) =>
          "*" +
          args.length +
          "\r\n" +
          args.map((value) => "$" + Buffer.byteLength(value) + "\r\n" + value + "\r\n").join(""),
      )
      .join("");
    const output = docker(
      ["exec", "-i", id, "redis-cli", "--tls", "--cacert", "/fixture/server.crt", "--pipe"],
      payload,
    );
    assert.ok(output.includes("errors: 0, replies: 5"));
    const source = create(port);
    for (const [tenant, expected] of [
      ["blue", "თბილისი"],
      ["green", "other"],
    ]) {
      const one = start(source, "name", ["1"], tenant);
      assert.deepEqual(await one.result, [{ id: "1", value: expected }]);
      assert.deepEqual(await one.settled, { state: "settled", unknownRemoteOutcomes: 0 });
    }
    const many = start(source, "stock", ["2", "missing", "1"]);
    assert.deepEqual(await many.result, [
      { id: "2", value: "" },
      { id: "missing", value: null },
      { id: "1", value: "0" },
    ]);
    assert.equal((await many.settled).state, "settled");
    const wrong = create(port, { tenants: [{ ...tenants[0], namespace: "green" }] });
    const forbidden = start(wrong, "name", ["1"]);
    await assert.rejects(forbidden.result, (error) => {
      assert.deepEqual([error.message, error.cause?.message], ["UPSTREAM_ERROR", "Redis NOPERM"]);
      return true;
    });
    const wrongPassword = randomBytes(32).toString("hex");
    const stranger = create(port, { tenants: [{ ...tenants[0], password: wrongPassword }] });
    await assert.rejects(start(stranger, "name", ["1"]).result, (error) => {
      assert.equal(error.cause?.message, "Redis WRONGPASS");
      return true;
    });
    assert.equal((await forbidden.settled).unknownRemoteOutcomes, 0);
    const big = start(source, "name", ["big"]);
    await assert.rejects(big.result, /RESPONSE_LIMIT/u);
    assert.equal((await big.settled).unknownRemoteOutcomes, 1);
    assert.deepEqual(source.snapshot(), { active: 0, debt: 0, businessRequests: 4 });
  } finally {
    docker(["stop", id]);
  }
});
