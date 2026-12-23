import { referenceChromiumLaunchOptions } from "../../scripts/qualification/reference-browser.ts";
import { browserArtifactFor } from "../../scripts/qualification/reference-browser-contract.ts";
import { isCiComponentMode } from "../../scripts/qualification/docker-host.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromium, type BrowserContext } from "@playwright/test";
import { guardProfile } from "./profiles.mjs";
import { hostNetworkSettled } from "./host-network.ts";

/** Performance and image checks always require the reference binary. */
export async function trustedChromium() {
  return await launchTrustedBrowser(false);
}

/** Only the disposable proxy suites can select the runner's installed Chrome. */
export async function trustedProxyBrowser() {
  return await launchTrustedBrowser(isCiComponentMode());
}

/** Trust one owned proxy leaf in a fresh Chromium profile; never modify a system/user trust store. */
async function launchTrustedBrowser(hosted: boolean) {
  const profile = await guardProfile("pg17");
  const leaf = new X509Certificate(await readFile(join(profile.directory, "server.crt")));
  const root = new X509Certificate(await readFile(join(profile.directory, "ca.crt")));
  assert.equal(leaf.ca, false);
  assert.equal(root.ca, true);
  assert.equal(leaf.checkHost("localhost"), "localhost");
  assert.equal(leaf.checkIP("127.0.0.1"), "127.0.0.1");
  assert.equal(leaf.verify(root.publicKey), true);
  assert.ok(Date.parse(leaf.validFrom) <= Date.now() && Date.now() < Date.parse(leaf.validTo));
  const directory = resolve(".runtime/browser-trust", randomUUID());
  const storage = join(directory, "Default");
  await mkdir(storage, { recursive: true, mode: 0o700 });
  const database = new DatabaseSync(join(storage, "ServerCertificate"));
  const certificateSha256 = createHash("sha256").update(leaf.raw).digest("hex");
  try {
    database.exec("BEGIN IMMEDIATE");
    database.exec(
      "CREATE TABLE meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY,value LONGVARCHAR)",
    );
    database.prepare("INSERT INTO meta(key,value) VALUES(?,?)").run("version", "1");
    database.prepare("INSERT INTO meta(key,value) VALUES(?,?)").run("last_compatible_version", "1");
    database.exec(
      "CREATE TABLE certificates(sha256hash_hex TEXT PRIMARY KEY,der_cert BLOB NOT NULL,trust_settings BLOB NOT NULL)",
    );
    // CertificateMetadata.trust.trust_type = TRUSTED (3); the non-CA certificate becomes TRUSTED_LEAF.
    database
      .prepare("INSERT INTO certificates(sha256hash_hex,der_cert,trust_settings) VALUES(?,?,?)")
      .run(certificateSha256, leaf.raw, new Uint8Array([0x0a, 0x02, 0x08, 0x03]));
    database.exec("COMMIT");
  } finally {
    database.close();
  }
  let launched: BrowserContext | undefined;
  try {
    if (hosted) {
      await hostNetworkSettled();
    }
    const context = await chromium.launchPersistentContext(directory, {
      headless: true,
      ...(hosted ? { channel: "chrome" } : referenceChromiumLaunchOptions),
      ignoreHTTPSErrors: false,
      serviceWorkers: "block",
    });
    launched = context;
    const browser = context.browser();
    assert.ok(browser, "The isolated browser owner must be observable");
    const version = browser.version();
    const artifact = hosted ? null : browserArtifactFor("chromium", version);
    let closed = false;
    return {
      context,
      version,
      artifact,
      trust: Object.freeze({
        ...(hosted ? { browserMode: "hosted-chrome" } : {}),
        type: "isolated_chromium_user_certificate_database",
        certificateSha256,
        clusterId: profile.id,
        trust: "exact leaf certificate; standard hostname/validity verification remains active",
        databaseVersion: 1,
        systemTrustChanged: false,
        ignoreHTTPSErrors: false,
      }),
      async close() {
        if (!closed) {
          await context.close();
          assert.equal(browser.isConnected(), false, "Browser cleanup must settle");
          closed = true;
          await rm(directory, { recursive: true });
        }
      },
    };
  } catch (error) {
    if (launched) {
      await launched.close();
      assert.equal(launched.browser()?.isConnected(), false);
    }
    await rm(directory, { recursive: true });
    throw error;
  }
}
