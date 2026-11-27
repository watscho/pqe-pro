import { runConfiguredRuntime } from "../shared/infrastructure/runtime-process.ts";
import { createProviderRuntime } from "./runtime.ts";

await runConfiguredRuntime("provider", createProviderRuntime);
