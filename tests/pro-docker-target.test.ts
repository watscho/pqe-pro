import assert from "node:assert/strict";
import test from "node:test";
import { DockerRuntimeFencer } from "../src/execution/infrastructure/coordination/docker-fencer.ts";
import type { FencingJournal } from "../src/execution/infrastructure/coordination/fencing-journal.ts";

const target = Object.freeze({
  endpoint: "unix:///tmp/pqe-never-contacted.sock",
  runtimeId: "approved-runtime",
});
const images = new Map([["a".repeat(64), `sha256:${"b".repeat(64)}`]]);

void test("an explicit fencer rejects foreign-runtime bindings before any journal or Docker access", async () => {
  const journal: FencingJournal = {
    async read() {
      throw new Error("HISTORICAL_JOURNAL_MUST_NOT_BE_READ");
    },
    async write() {
      throw new Error("HISTORICAL_JOURNAL_MUST_NOT_BE_CHANGED");
    },
  };
  const fencer = new DockerRuntimeFencer(new Uint8Array(32), images, journal, target);
  await assert.rejects(
    fencer.fence({
      generation: "11111111-1111-4111-8111-111111111111",
      runtimeId: "old-runtime",
      containerId: "c".repeat(64),
      artifactHash: "a".repeat(64),
    }),
    /FOREIGN_DOCKER_RUNTIME/u,
  );
});

void test("the fencer snapshots trusted target configuration and rejects nonlocal or malformed endpoints", async () => {
  const journal: FencingJournal = {
    async read() {
      return null;
    },
    async write() {
      throw new Error("UNEXPECTED_WRITE");
    },
  };
  for (const endpoint of [
    "tcp://127.0.0.1:2375",
    "ssh://foreign",
    "unix://relative",
    "unix:///tmp/a\u0000b",
    "unix:///tmp/a\nb",
  ]) {
    assert.throws(
      () => new DockerRuntimeFencer(new Uint8Array(32), images, journal, { ...target, endpoint }),
    );
  }
  const mutable: { endpoint: string; runtimeId: string } = { ...target };
  const fencer = new DockerRuntimeFencer(new Uint8Array(32), images, journal, mutable);
  mutable.runtimeId = "changed-runtime";
  await assert.rejects(
    fencer.fence({
      generation: "11111111-1111-4111-8111-111111111111",
      runtimeId: mutable.runtimeId,
      containerId: "c".repeat(64),
      artifactHash: "a".repeat(64),
    }),
    /FOREIGN_DOCKER_RUNTIME/u,
  );
});
