export interface AuthorityToken {
  readonly owner: string;
  readonly epoch: string;
}
export interface RuntimeBinding {
  readonly generation: string;
  readonly runtimeId: string;
  readonly containerId: string;
  readonly artifactHash: string;
}
export interface RuntimeReceipt extends RuntimeBinding {
  /** Only a fence has a defined proof; quiescence is not implemented. */
  readonly action: "fenced";
  readonly proof: string;
}
export interface RuntimeReceiptVerifier {
  verify(receipt: RuntimeReceipt): Promise<boolean>;
}
export interface RuntimeFencer extends RuntimeReceiptVerifier {
  fence(binding: RuntimeBinding): Promise<RuntimeReceipt>;
}
export interface SettlementProbe {
  readonly healthy?: boolean;
  verify(identity: Readonly<Record<string, string | number>>): Promise<boolean>;
  verifyAll(identities: readonly Readonly<Record<string, string | number>>[]): Promise<boolean>;
}
