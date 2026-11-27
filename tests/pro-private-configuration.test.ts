import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, chmod, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPrivateConfiguration } from "../src/shared/infrastructure/private-configuration.ts";

void test("private runtime configuration rejects symlinks, permissions, oversized and ambiguous JSON", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pqe-private-config-"));
  const path = join(directory, "config.json");
  try {
    await writeFile(path, '{"value":1}', { mode: 0o600 });
    assert.deepEqual(await readPrivateConfiguration(path), { value: 1 });
    const alias = join(directory, "alias.json");
    await symlink(path, alias);
    await assert.rejects(readPrivateConfiguration(alias));
    await assert.rejects(
      readPrivateConfiguration(directory),
      /PRIVATE_CONFIGURATION_PERMISSIONS_OR_SIZE/u,
    );
    await chmod(path, 0o644);
    await assert.rejects(
      readPrivateConfiguration(path),
      /PRIVATE_CONFIGURATION_PERMISSIONS_OR_SIZE/u,
    );
    await chmod(path, 0o600);
    await writeFile(path, "x".repeat(131073));
    await assert.rejects(
      readPrivateConfiguration(path),
      /PRIVATE_CONFIGURATION_PERMISSIONS_OR_SIZE/u,
    );
    await writeFile(path, '{"value":1,"value":2}');
    await assert.rejects(readPrivateConfiguration(path), /INVALID_JSON/u);
    await writeFile(path, Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]));
    await assert.rejects(readPrivateConfiguration(path), /PRIVATE_CONFIGURATION_BOM/u);
    await writeFile(path, Buffer.from([0x7b, 0x22, 0xc0, 0x80, 0x22, 0x3a, 0x31, 0x7d]));
    await assert.rejects(readPrivateConfiguration(path));
  } finally {
    await rm(directory, { recursive: true });
  }
});
