import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { X509Certificate, createPrivateKey, createPublicKey } from "node:crypto";
import { certificateAuthorityArguments } from "../pro/profiles.mjs";

const execute = promisify(execFile);

test("qualification CA is self-signed with explicit critical CA constraints across installed OpenSSL implementations", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pqe-ca-contract-"));
  const implementations = ["openssl"];
  if (process.platform === "darwin") {
    implementations[0] = "/usr/bin/openssl";
    const homebrew = "/opt/homebrew/opt/openssl@3/bin/openssl";
    try {
      await access(homebrew);
      implementations.push(homebrew);
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
  }

  try {
    for (const [index, binary] of implementations.entries()) {
      const target = join(directory, String(index));
      await mkdir(target, { mode: 0o700 });
      await execute(binary, certificateAuthorityArguments(target), {
        timeout: 5000,
        maxBuffer: 65536,
      });
      const certificate = new X509Certificate(await readFile(join(target, "ca.crt")));
      const key = createPublicKey(createPrivateKey(await readFile(join(target, "ca.key"))));

      assert.equal(certificate.ca, true);
      assert.equal(certificate.subject, "CN=PQE isolated qualification CA");
      assert.equal(certificate.issuer, certificate.subject);
      assert.equal(certificate.verify(key), true);
      assert.deepEqual(
        certificate.publicKey.export({ type: "spki", format: "der" }),
        key.export({ type: "spki", format: "der" }),
      );
      assert.equal(
        Date.parse(certificate.validTo) - Date.parse(certificate.validFrom),
        30 * 86400000,
      );

      const description = await execute(
        binary,
        ["x509", "-in", join(target, "ca.crt"), "-noout", "-text"],
        { timeout: 5000, maxBuffer: 65536 },
      );
      assert.match(description.stdout, /X509v3 Basic Constraints: critical\s+CA:TRUE/u);
    }
  } finally {
    await rm(directory, { recursive: true });
  }
});
