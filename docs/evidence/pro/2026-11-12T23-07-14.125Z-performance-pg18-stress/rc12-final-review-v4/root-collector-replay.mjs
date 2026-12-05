import { readFile } from "node:fs/promises";
import { EvidenceReader, inspectPerformance } from "/Users/Vacho_Aivazov/Documents/pqe/scripts/qualification/final-receipts.mjs";
for (const spec of process.argv.slice(2)) {
  const [directory, profile, mode] = spec.split(",");
  const manifest = JSON.parse(await readFile(directory + "/manifest.json", "utf8"));
  const frozen = JSON.parse(await readFile(directory + "/performance-frozen.json", "utf8"));
  const candidate = {
    runId: manifest.runId,
    inputs: manifest.sourceHashesFrozenBeforeRun,
    browserArtifact: manifest.referenceBrowser?.artifact,
    packageSha256: frozen.artifacts.packageSha256,
    imageIds: [frozen.artifacts.worker.image, frozen.artifacts.control.image, frozen.artifacts.provider.image],
  };
  try {
    const value = await inspectPerformance(new EvidenceReader(), directory, profile, mode, candidate);
    console.log(directory.slice(18, 37), profile, mode, "ACCEPTED", Object.keys(value).slice(0, 6).join(","));
  } catch (error) {
    const where = String(error.stack || "").split("\n").filter((l) => l.includes("final-receipts.mjs")).slice(0, 3).map((l) => l.trim().replace(/.*final-receipts\.mjs:/, ":").replace(/\)$/, "")).join(" <- ");
    const issue = error.issues ? JSON.stringify(error.issues.slice(0, 2)).slice(0, 300) : "";
    console.log(directory.slice(18, 37), profile, mode, "REJECTED", String(error.message).split("\n")[0].slice(0, 120), "|", where, issue);
  }
}
