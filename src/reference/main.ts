import { runConfiguredRuntime } from "../shared/infrastructure/runtime-process.ts";
import { createReferenceRuntime } from "./runtime.ts";

await runConfiguredRuntime("worker", createReferenceRuntime);
