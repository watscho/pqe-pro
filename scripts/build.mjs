import { build } from "esbuild";
import { cp, mkdir, writeFile } from "node:fs/promises";

await mkdir(".runtime", { recursive: true });

async function browserBundle({ entryPoint, output, metadata, tsconfig, comparison = false }) {
  const result = await build({
    entryPoints: [entryPoint],
    bundle: true,
    outfile: output,
    platform: "browser",
    format: "esm",
    target: ["es2022"],
    sourcemap: true,
    metafile: true,
    ...(tsconfig ? { tsconfig } : {}),
  });
  const inputs = Object.keys(result.metafile.inputs);
  const forbidden = inputs.filter(
    (path) =>
      /src\/(?:server|.*\/infrastructure)\//u.test(path) ||
      (path.startsWith("tests/") &&
        (!comparison ||
          (!path.startsWith("tests/delivery/browser/") &&
            !["tests/delivery/status.ts", "tests/delivery/protocol.ts"].includes(path)))),
  );

  if (forbidden.length) {
    throw new Error(`Server code in browser bundle: ${forbidden.join(", ")}`);
  }

  await writeFile(metadata, JSON.stringify(result.metafile, null, 2));
  process.stdout.write(
    `[pqe] browser bundle: ${output}; ${inputs.length} inputs; server graph excluded\n`,
  );
}

await browserBundle({
  entryPoint: "tests/delivery/browser/panels.ts",
  comparison: true,
  output: "artifacts/delivery/app.js",
  metadata: ".runtime/browser-metafile.json",
});

await mkdir("artifacts/reference-browser", { recursive: true });
await browserBundle({
  entryPoint: "src/reference/browser.tsx",
  output: "artifacts/reference-browser/app.js",
  metadata: ".runtime/reference-browser-metafile.json",
  tsconfig: "tsconfig.browser.json",
});
await cp("infra/reference/index.html", "artifacts/reference-browser/index.html");
await cp("infra/reference/styles.css", "artifacts/reference-browser/styles.css");
