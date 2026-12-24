// A registry on loopback with the packed @pqe-pro tarballs, for checks that install them as a user
// would. It describes each tarball as npm's registry does. That matters: npm learns only from the
// registry that a package brings its own lock (`_hasShrinkwrap`) and then installs it differently,
// so an installation from a tarball path does not show what users get. Everything else comes from
// the npm registry. Kept free of syntax and APIs newer than the oldest Node the packages claim.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { packageArchive } from "./qualification/archive.mjs";

const latest = fileURLToPath(new URL("../.runtime/latest-packages.json", import.meta.url));

/** Starts the registry for the last `npm run pack:private`, after checking every tarball digest. */
export async function startPackageRegistry() {
  const { packages } = JSON.parse(await readFile(latest, "utf8"));
  const published = new Map();
  for (const [name, { path, sha256 }] of Object.entries(packages)) {
    const tarball = await readFile(path);
    const digest = createHash("sha256").update(tarball).digest("hex");
    assert.equal(digest, sha256, `Packed tarball changed: ${name}`);
    const files = packageArchive(tarball);
    published.set(name, {
      tarball,
      manifest: JSON.parse(files.get("package.json").toString("utf8")),
      locked: files.has("npm-shrinkwrap.json"),
    });
  }

  const server = createServer((request, response) => {
    const path = decodeURIComponent(request.url);
    const name = path.replace(/^\/(?:tarball\/)?/u, "");
    const found = published.get(name);
    if (!found) {
      response.writeHead(404).end();
      return;
    }
    if (path.startsWith("/tarball/")) {
      response.end(found.tarball);
      return;
    }
    const { manifest, tarball, locked } = found;
    const integrity = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
    const version = {
      ...manifest,
      ...(locked ? { _hasShrinkwrap: true } : {}),
      dist: { integrity, tarball: `http://${request.headers.host}/tarball/${name}` },
    };
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        name,
        "dist-tags": { latest: manifest.version },
        versions: { [manifest.version]: version },
      }),
    );
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;

  return {
    manifests: new Map([...published].map(([name, { manifest }]) => [name, manifest])),
    /** The content of an application's .npmrc: only @pqe-pro packages come from this registry. */
    npmrc: `@pqe-pro:registry=${origin}\n`,
    /**
     * The installed versions of every package in an application's package-lock.json, one entry for
     * each copy. Refuses a @pqe-pro package that came from anywhere else.
     */
    copies(lock) {
      const copies = new Map();
      for (const [path, info] of Object.entries(lock.packages)) {
        if (path) {
          const name = path.split("node_modules/").at(-1);
          copies.set(name, [...(copies.get(name) ?? []), info.version]);
          if (name.startsWith("@pqe-pro/")) {
            assert.ok(info.resolved?.startsWith(origin), `${path} must come from a local tarball`);
          }
        }
      }
      return copies;
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
