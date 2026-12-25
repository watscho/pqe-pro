import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { commandFailure, profileTarget } from "../pro/profiles.mjs";

const text = (path) => readFile(new URL(`../../${path}`, import.meta.url), "utf8");

test("hosted CI reserves the port of every test database before a job uses the network", async () => {
  const [script, postgres] = await Promise.all([
    text("scripts/ci-reserve-ports.sh"),
    text("scripts/postgres.mjs"),
  ]);
  const reserved = /^ports=([\d,]+)$/mu.exec(script)?.[1].split(",").map(Number);
  const [, cluster] = /^const port = (\d+);$/mu.exec(postgres) ?? [];
  assert.deepEqual(reserved, [
    Number(cluster),
    ...["pg17", "pg18", "control"].map((name) => profileTarget(name).port),
  ]);

  const starting = [];
  for (const workflow of ["ci", "measurements"]) {
    const [, body] = (await text(`.github/workflows/${workflow}.yml`)).split("\njobs:\n");
    for (const job of body.split(/^(?= {2}[a-z0-9-]+:$)/mu)) {
      if (/npm run db:up|profiles\.mjs up/u.test(job)) {
        const [, , next] = job.split(/^ {6}- /mu);
        const name = `${workflow}: ${job.trim().split(":")[0]}`;
        starting.push(name);
        assert.match(next, /^ {8}run: scripts\/ci-reserve-ports\.sh$/mu, name);
      }
    }
  }
  assert.deepEqual(starting, [
    "ci: postgres",
    "ci: faults",
    "ci: adapters",
    "ci: coordination",
    "measurements: soak",
    "measurements: benchmark",
  ]);
});

test("a failed Docker command names its reason, and no other command does", () => {
  const stderr =
    "Error response from daemon: failed to bind host port 127.0.0.1:58432/tcp: address already in use\n" +
    "failed to start containers: 1f2e\n";
  assert.equal(
    commandFailure("docker", ["start", "1f2e"], { status: 1, stderr }).message,
    "docker start failed (1): Error response from daemon: failed to bind host port " +
      "127.0.0.1:58432/tcp: address already in use failed to start containers: 1f2e",
  );
  assert.equal(
    commandFailure("docker", ["ps"], { status: 1, stderr: "x".repeat(10_000) }).message,
    `docker ps failed (1): ${"x".repeat(500)}`,
  );
  assert.equal(
    commandFailure("docker", ["ps"], { status: null }).message,
    "docker ps failed (unavailable)",
  );
  assert.equal(
    commandFailure("openssl", ["req"], { status: 1, stderr: "private" }).message,
    "openssl req failed (1)",
  );
});
