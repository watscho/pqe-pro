import type { Schema } from "../execution/domain/query-model.ts";
import type { CooperativeBusiness } from "./application/ports.ts";
import type { CooperativeProvider } from "./application/provider.ts";
import { createProviderHost, httpProviderConfigSchema, type HttpProviderConfig } from "./host.ts";

export interface ProviderContext {
  readonly signal: AbortSignal;
  /** Monotonic deadline in the same time base as performance.now(). */
  readonly deadlineAtMs: number;
}

export interface ProviderHandler<Input, Output> {
  /** All work must stop when this runtime is fenced. No detached or external work. */
  readonly scope: "runtime_owned";
  readonly input: Schema<Input>;
  readonly output: Schema<Output>;
  readonly execute: (input: Input, context: ProviderContext) => Promise<Output>;
}

export interface HttpProvider {
  readonly ready: boolean;
  snapshot(): ReturnType<CooperativeProvider["snapshot"]>;
  close(): Promise<void>;
}

export function providerBusiness<Input, Output>(
  handler: ProviderHandler<Input, Output>,
): CooperativeBusiness {
  const { scope, input, output, execute } = handler;
  const declaredScope: unknown = scope;
  if (
    declaredScope !== "runtime_owned" ||
    typeof execute !== "function" ||
    typeof input.parse !== "function" ||
    typeof output.parse !== "function"
  ) {
    throw new Error("INVALID_PROVIDER_HANDLER");
  }
  const parseInput = input.parse.bind(input);
  const parseOutput = output.parse.bind(output);
  return Object.freeze({
    scope,
    async execute(raw: unknown, context: ProviderContext) {
      const value = parseInput(raw);
      context.signal.throwIfAborted();
      const result = await execute.call(handler, value, context);
      context.signal.throwIfAborted();
      return parseOutput(result);
    },
  });
}

/** Verify and claim the durable ledger before accepting any HTTPS request. */
export async function startHttpProvider<Input, Output>(
  raw: HttpProviderConfig,
  handler: ProviderHandler<Input, Output>,
): Promise<HttpProvider> {
  const config = httpProviderConfigSchema.parse(raw);
  const { store, provider, server } = createProviderHost(config, providerBusiness(handler));
  try {
    await store.verify();
    await store.claim(config.recoveryProof);
    if (config.recoveryProof) {
      await store.reconcile(config.recoveryProof);
    }
    await server.listen(config.listen.host, config.listen.port);
  } catch (error) {
    try {
      await store.close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "PROVIDER_STARTUP_CLEANUP_UNCONFIRMED", {
        cause: cleanupError,
      });
    }
    throw error;
  }
  let closing: Promise<void> | undefined;
  const close = async () => {
    try {
      await server.close();
    } catch (error) {
      // Preserve the durable owner if settlement could not be proven.
      await store.disconnect();
      throw error;
    }
    await store.close();
  };
  return Object.freeze({
    get ready() {
      return provider.ready;
    },
    snapshot: () => provider.snapshot(),
    close: () => (closing ??= close()),
  });
}
