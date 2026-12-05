import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { ciReferenceNodeImage } from "../../scripts/qualification/docker-host.mjs";

/** The recorded reference Node 24.16.0 image; CI component mode names its own pinned pull. */
export const referenceNodeImage =
  ciReferenceNodeImage() ??
  "sha256:2c87ef9bd3c6a3bd4b472b4bec2ce9d16354b0c574f736c476489d09f560a203";

export async function fixtureFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const paths = await Promise.all(
    entries
      .filter((entry) => entry.name !== ".DS_Store")
      .map((entry) => {
        const path = join(directory, entry.name);
        return entry.isDirectory() ? fixtureFiles(path) : Promise.resolve([path]);
      }),
  );
  return paths.flat();
}

export async function compiledArtifactHash(): Promise<string> {
  const hash = createHash("sha256");
  for (const path of [
    ...(await fixtureFiles("dist")),
    "package.json",
    "package-lock.json",
  ].sort()) {
    hash.update(path);
    hash.update(await readFile(path));
  }
  return hash.digest("hex");
}
