import type { ProviderStatus, ProviderOwner } from "../domain/model.ts";
import type { RuntimeReceipt } from "../../execution/application/distributed-ports.ts";
export interface ProviderStore {
  readonly ready: boolean;
  readonly providerId: string;
  readonly owner: ProviderOwner;
  /** Optional cached observation only; it must never acquire or release ownership. */
  observeSettlementOverrun?(operationId: string): void;
  claim(previousReceipt?: RuntimeReceipt): Promise<void>;
  begin(
    operationId: string,
    generation: string,
    inputHash: string,
    expired: boolean,
  ): Promise<{ readonly fresh: boolean; readonly status: ProviderStatus }>;
  status(operationId: string): Promise<ProviderStatus>;
  cancel(operationId: string, generation: string): Promise<void>;
  finish(
    operationId: string,
    outcome: "ready" | "cancelled" | "rejected",
    value: unknown,
  ): Promise<ProviderStatus>;
  reconcile(receipt: RuntimeReceipt): Promise<number>;
  close(): Promise<void>;
}
export interface CooperativeBusiness {
  /** Only qualified runtime-owned computation is covered by the Docker settlement reference. */
  readonly scope: "runtime_owned";
  execute(
    input: unknown,
    context: { readonly signal: AbortSignal; readonly deadlineAtMs: number },
  ): Promise<unknown>;
}
