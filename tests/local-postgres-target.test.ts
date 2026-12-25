import assert from "node:assert/strict";
import test from "node:test";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  guardLocalPostgresPath,
  localProjectRoot,
  selectLocalPostgresTarget,
} from "./postgres/target.ts";
import { guardQualificationPath, qualificationTarget } from "./postgres/qualification-target.ts";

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
  // The guard refuses a root behind a symbolic link, such as the temporary directory of macOS.
  const root = await realpath(await mkdtemp(join(tmpdir(), "pqe-local-target-")));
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
  for (const name of ["target.ts", "qualification-target.ts"]) {
    const source = await readFile(join(localProjectRoot, "tests/postgres", name), "utf8");
    assert.equal(/\/Users\/|\/home\/|Documents\//u.test(source), false, name);
  }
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

void test("the local selection names no set or cluster of its own", async () => {
  const source = await readFile(join(localProjectRoot, "tests/postgres/target.ts"), "utf8");
  assert.doesNotMatch(source, /candidate-\d|[0-9a-f]{8}-[0-9a-f]{4}-/u);

  const pinned = {
    qualificationSet: "candidate-other",
    clusterId: "a9f2f0d4-52b7-4a55-9d0c-6f6f4f7b8f11",
    nativeVersion: "18.1",
  };
  const root = await checkout([pinned.qualificationSet]);
  try {
    assert.deepEqual(
      selectLocalPostgresTarget(
        root,
        { PQE_PRO_QUALIFICATION_SET: pinned.qualificationSet },
        pinned,
      ),
      {
        directory: join(root, ".runtime", pinned.qualificationSet, "legacy-postgres"),
        clusterId: pinned.clusterId,
        nativeVersion: pinned.nativeVersion,
      },
    );
    // The set that was pinned before is no longer a selection.
    assert.throws(
      () => selectLocalPostgresTarget(root, { PQE_PRO_QUALIFICATION_SET: activeSet }, pinned),
      /M5_LEGACY_EXPLICIT_TARGET_REQUIRED/u,
    );
  } finally {
    await rm(root, { recursive: true });
  }
});

void test("the path guard refuses a changed target, a path outside it and untrusted components", async () => {
  const root = await checkout([activeSet]);
  const target = qualificationTarget(root, {});
  const guard = (path: string, selected: Parameters<typeof guardQualificationPath>[2] = target) =>
    guardQualificationPath(root, target, selected, path);
  const owner = join(target.directory, "owner.json");
  try {
    // Nothing exists yet: the first missing component ends the check.
    await guard(owner);
    await mkdir(join(target.directory, "data"), { recursive: true });
    await writeFile(owner, "{}");
    await guard(owner);
    await guard(target.directory);
    await guard(join(target.directory, "data", "absent"));

    for (const changed of [
      { ...target, clusterId: "foreign" },
      { ...target, directory: join(root, ".runtime", "candidate-foreign", "legacy-postgres") },
      { directory: target.directory },
    ]) {
      await assert.rejects(guard(owner, changed), /M5_LEGACY_TARGET_CHANGED/u);
    }
    for (const outside of [
      join(target.directory, "..", "owner.json"),
      join(root, ".runtime", activeSet),
      `${target.directory}-copy`,
      "/etc/hosts",
    ]) {
      await assert.rejects(guard(outside), /M5_LEGACY_PATH_OUTSIDE_TARGET/u);
    }

    await symlink(owner, join(target.directory, "linked.json"));
    await symlink(join(target.directory, "data"), join(target.directory, "linked"));
    await writeFile(join(target.directory, "copied.json"), "{}");
    await link(join(target.directory, "copied.json"), join(target.directory, "second.json"));
    for (const untrusted of ["linked.json", "linked/file", "copied.json", "owner.json/file"]) {
      await assert.rejects(
        guard(join(target.directory, untrusted)),
        /M5_LEGACY_UNTRUSTED_PATH/u,
        untrusted,
      );
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

void test("the path guard refuses a checkout reached through a symbolic link", async () => {
  const root = await checkout([activeSet]);
  const linked = `${root}-linked`;
  try {
    await symlink(root, linked);
    const target = qualificationTarget(linked, {});
    await assert.rejects(
      guardQualificationPath(linked, target, target, join(target.directory, "owner.json")),
      /M5_LEGACY_TARGET_CHANGED/u,
    );
  } finally {
    await rm(linked, { force: true });
    await rm(root, { recursive: true });
  }
});
