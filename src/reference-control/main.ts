import { runConfiguredRuntime } from "../shared/infrastructure/runtime-process.ts";
import { createControlRuntime } from "./runtime.ts";

await runConfiguredRuntime("control", createControlRuntime, (runtime) => ({
  authority: runtime.service.token,
}));
