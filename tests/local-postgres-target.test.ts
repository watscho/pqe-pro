import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  guardLocalPostgresPath,
  localProjectRoot,
  selectLocalPostgresTarget,
} from "../src/catalog/infrastructure/local-postgres-target.ts";

const activeSet = "candidate-20261112-m5-rc12";
const ambient = [
  "DATABASE_URL",
  "PGHOST",
  "PGPORT",
  "PGDATABASE",
  "PGUSER",
  "PGPASSWORD",
  "PGSERVICE",
  "PGSERVICEFILE",
  "PGOPTIONS",
];

async function checkout(sets: readonly string[] | null) {
  const root = await mkdtemp(join(tmpdir(), "pqe-local-target-"));
  if (sets) {
    await mkdir(join(root, ".runtime"));
    for (const set of sets) {
      await mkdir(join(root, ".runtime", set));
    }
  }
  return root;
}

void test("the project root is derived from the module location, and no host path is in source", async () => {
  assert.equal(localProjectRoot, resolve(fileURLToPath(new URL("../", import.meta.url))));
  const source = await readFile(
    join(localProjectRoot, "src/catalog/infrastructure/local-postgres-target.ts"),
    "utf8",
  );
  assert.equal(/\/Users\/|\/home\/|Documents\//u.test(source), false);
});

void test("the reference checkout requires the explicit active set and refuses ambient overrides", async () => {
  for (const sets of [[activeSet], ["candidate-20261104-rc11"], [activeSet, "postgres"]]) {
    const root = await checkout(sets);
    try {
      const target = selectLocalPostgresTarget(root, { PQE_PRO_QUALIFICATION_SET: activeSet });
      assert.deepEqual(target, {
        directory: join(root, ".runtime", activeSet, "legacy-postgres"),
        clusterId: "7f1aed59-2b46-435b-a294-04f41829928f",
        nativeVersion: "17.6",
      });
      for (const selected of [undefined, "component", "candidate-20261112-m5-rc13"]) {
        assert.throws(
          () =>
            selectLocalPostgresTarget(
              root,
              selected === undefined ? {} : { PQE_PRO_QUALIFICATION_SET: selected },
            ),
          /M5_LEGACY_EXPLICIT_TARGET_REQUIRED/u,
        );
      }
      for (const name of ambient) {
        assert.throws(
          () =>
            selectLocalPostgresTarget(root, {
              PQE_PRO_QUALIFICATION_SET: activeSet,
              [name]: "foreign",
            }),
          /M5_LEGACY_AMBIENT_DATABASE_OVERRIDE/u,
        );
      }
    } finally {
      await rm(root, { recursive: true });
    }
  }
});

void test("a checkout without qualification sets keeps the default target and refuses the active set", async () => {
  for (const sets of [null, [], ["postgres"]]) {
    const root = await checkout(sets);
    try {
      assert.deepEqual(selectLocalPostgresTarget(root, {}), {
        directory: join(root, ".runtime/postgres"),
      });
      assert.throws(
        () => selectLocalPostgresTarget(root, { PQE_PRO_QUALIFICATION_SET: activeSet }),
        /M5_LEGACY_PROJECT_ROOT_MISMATCH/u,
      );
    } finally {
      await rm(root, { recursive: true });
    }
  }
});

void test("a .runtime file holds no qualification set; an unreadable .runtime fails closed", async () => {
  const file = await checkout(null);
  const unreadable = await checkout([activeSet]);
  try {
    await writeFile(join(file, ".runtime"), "not a directory");
    assert.deepEqual(selectLocalPostgresTarget(file, {}), {
      directory: join(file, ".runtime/postgres"),
    });
    await chmod(join(unreadable, ".runtime"), 0o000);
    assert.throws(() => selectLocalPostgresTarget(unreadable, {}), /EACCES/u);
  } finally {
    await chmod(join(unreadable, ".runtime"), 0o700);
    await rm(file, { recursive: true });
    await rm(unreadable, { recursive: true });
  }
});

void test("a custody target selected for another checkout grants no path access", async () => {
  const root = await checkout([activeSet]);
  try {
    const foreign = selectLocalPostgresTarget(root, { PQE_PRO_QUALIFICATION_SET: activeSet });
    await assert.rejects(
      guardLocalPostgresPath(foreign, join(foreign.directory, "owner.json")),
      /M5_LEGACY_(?:TARGET_CHANGED|EXPLICIT_TARGET_REQUIRED|PROJECT_ROOT_MISMATCH)/u,
    );
  } finally {
    await rm(root, { recursive: true });
  }
});
