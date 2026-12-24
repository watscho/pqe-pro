import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { serverPackages } from "../src/next/config.ts";
import { sharedPqe } from "../src/next/shared.ts";
import { deferred, flush } from "./helpers.ts";

interface Closable {
  close(): Promise<void>;
}
function environment(context: TestContext, value: string, name = "NODE_ENV") {
  const before = process.env[name];
  process.env[name] = value;
  context.after(() => {
    if (before === undefined) {
      Reflect.deleteProperty(process.env, name);
    } else {
      process.env[name] = before;
    }
  });
}
/** What one evaluation of the host's module creates. */
function evaluation(version: string, log: string[]) {
  return () => {
    log.push(`create ${version}`);
    return Promise.resolve({
      version,
      close() {
        log.push(`close ${version}`);
        return Promise.resolve();
      },
    });
  };
}

void test("every copy of a module shares one instance, created at the first use", async (t) => {
  environment(t, "production");
  const log: string[] = [];
  const route = sharedPqe(evaluation("route", log), t.name);
  const page = sharedPqe(evaluation("page", log), t.name);
  await flush();
  assert.deepEqual(log, []);

  const [first, second] = await Promise.all([route(), page()]);
  assert.equal(first, second);
  assert.equal(await route(), first);
  assert.deepEqual(log, ["create route"]);
});

void test("names separate instances", async (t) => {
  environment(t, "production");
  const log: string[] = [];
  const shop = sharedPqe(evaluation("shop", log), `${t.name} shop`);
  const admin = sharedPqe(evaluation("admin", log), `${t.name} admin`);
  assert.equal((await shop()).version, "shop");
  assert.equal((await admin()).version, "admin");
});

void test("a build never creates an instance", async (t) => {
  environment(t, "production");
  environment(t, "phase-production-build", "NEXT_PHASE");
  const log: string[] = [];
  const pqe = sharedPqe(evaluation("build", log), t.name);
  // The real Next.js refuses here, because this test runs outside of a page.
  await assert.rejects(pqe(), /outside a request scope/u);
  assert.deepEqual(log, []);
});

void test("simultaneous requests share a failed start, and the next one tries again", async (t) => {
  environment(t, "production");
  const outcomes = [deferred<Closable>(), deferred<Closable>()];
  let attempts = 0;
  const pqe = sharedPqe(() => outcomes[attempts++]?.promise ?? assert.fail("too many"), t.name);

  const waiting = [pqe(), pqe()];
  await flush();
  assert.equal(attempts, 1);
  outcomes[0]?.reject(new Error("DATABASE_DOWN"));
  for (const request of waiting) {
    await assert.rejects(request, { message: "DATABASE_DOWN" });
  }

  const instance = { close: () => Promise.resolve() };
  const next = pqe();
  outcomes[1]?.resolve(instance);
  assert.equal(await next, instance);
  assert.equal(await pqe(), instance);
  assert.equal(attempts, 2);
});

void test("an exception of create is a failed start as well", async (t) => {
  environment(t, "production");
  let attempts = 0;
  const pqe = sharedPqe((): Promise<Closable> => {
    attempts++;
    throw new Error("MISSING_SETTING");
  }, t.name);
  await assert.rejects(pqe(), { message: "MISSING_SETTING" });
  await assert.rejects(pqe(), { message: "MISSING_SETTING" });
  assert.equal(attempts, 2);
});

void test("close() ends the running instance and creates none", async (t) => {
  environment(t, "production");
  const log: string[] = [];
  const route = sharedPqe(evaluation("route", log), t.name);
  const shutdown = sharedPqe(evaluation("shutdown", log), t.name);
  await shutdown.close();
  assert.deepEqual(log, []);

  const instance = await route();
  await shutdown.close();
  assert.deepEqual(log, ["create route", "close route"]);
  // A late request gets the closed instance, which refuses it, and not a new one.
  assert.equal(await route(), instance);

  const failing = sharedPqe(() => Promise.reject(new Error("DATABASE_DOWN")), `${t.name} failing`);
  const request = failing();
  await failing.close();
  await assert.rejects(request, { message: "DATABASE_DOWN" });
});

void test("in development an edit replaces the instance once and closes the old one", async (t) => {
  environment(t, "development");
  const log: string[] = [];
  const route = sharedPqe(evaluation("one", log), t.name);
  assert.equal((await route()).version, "one");

  const edited = sharedPqe(evaluation("two", log), t.name);
  assert.equal((await edited()).version, "two");
  // A page that still holds the copy from before the edit gets the new code too.
  assert.equal((await route()).version, "two");
  await flush();
  assert.deepEqual(log, ["create one", "create two", "close one"]);
});

void test("an instance that failed or cannot close does not disturb its replacement", async (t) => {
  environment(t, "development");
  const broken = sharedPqe(() => Promise.reject(new Error("BROKEN_EDIT")), t.name);
  const lost = broken();
  const stuck = sharedPqe(
    () => Promise.resolve({ close: () => Promise.reject(new Error("CLOSE_FAILED")) }),
    t.name,
  );
  await assert.rejects(lost, { message: "BROKEN_EDIT" });
  await stuck();
  const log: string[] = [];
  const repaired = sharedPqe(evaluation("three", log), t.name);
  assert.equal((await repaired()).version, "three");
  await flush();
  assert.deepEqual(log, ["create three"]);
});

void test("serverPackages names every package that runs on the server", async () => {
  // Next.js has to bundle its own integration, and the others run in the browser.
  const bundled = new Set(["browser", "react", "next", "vue", "angular"]);
  const packages = await readdir("packages", { withFileTypes: true });
  assert.deepEqual(
    serverPackages.toSorted(),
    packages
      .filter((entry) => entry.isDirectory() && !bundled.has(entry.name))
      .map((entry) => `@pqe-pro/${entry.name}`)
      .toSorted(),
  );
});
