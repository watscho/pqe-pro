import { main } from "./bootstrap-control-v6.mjs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await main(process.argv.slice(2), "outcome_lookup_v2");

    process.stdout.write(JSON.stringify(result) + "\n");
  } catch {
    process.stdout.write(
      JSON.stringify({ passed: false, code: "CONTROL_OUTCOME_LOOKUP_V2_BOOTSTRAP_UNCONFIRMED" }) +
        "\n",
    );
    process.exitCode = 1;
  }
}
