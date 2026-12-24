import { createPublicKey, verify } from "node:crypto";
import * as z from "zod";
import type { RuntimeReceipt } from "../../application/distributed-ports.ts";
import { parseBoundedJson } from "../../../shared/application/bounded-json.ts";
export const runtimeEvidenceSchema = z.strictObject({
  version: z.literal(1),
  binding: z.strictObject({
    generation: z.uuid(),
    runtimeId: z.string().min(1).max(128),
    containerId: z.string().regex(/^[a-f0-9]{64}$/u),
    artifactHash: z.string().regex(/^[a-f0-9]{64}$/u),
  }),
  action: z.literal("fenced"),
  image: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  exitCode: z.number().int(),
  finishedAt: z.string().min(1).max(64),
  removed: z.literal(true),
});
/** Verification-only port: application/provider containers never receive a receipt-signing secret. */
export class PublicRuntimeReceiptVerifier {
  #key: ReturnType<typeof createPublicKey>;
  #images: ReadonlyMap<string, string>;
  constructor(publicKey: string, images: ReadonlyMap<string, string>) {
    this.#key = createPublicKey(publicKey);
    if (this.#key.asymmetricKeyType !== "ed25519") {
      throw new Error("UNSUPPORTED_FENCER_KEY");
    }
    this.#images = new Map(images);
  }
  verify(receipt: RuntimeReceipt): Promise<boolean> {
    try {
      if (
        receipt.proof.length > 4096 ||
        !/^v2\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(receipt.proof)
      ) {
        return Promise.resolve(false);
      }
      const [, body, encoded] = receipt.proof.split(".");
      if (!body || !encoded) {
        return Promise.resolve(false);
      }
      const signature = Buffer.from(encoded, "base64url");
      if (
        signature.toString("base64url") !== encoded ||
        !verify(null, Buffer.from(body), this.#key, signature)
      ) {
        return Promise.resolve(false);
      }
      const data = runtimeEvidenceSchema.parse(
        parseBoundedJson(Buffer.from(body, "base64url").toString("utf8"), {
          maxDepth: 6,
          maxKeys: 32,
          maxArrayItems: 16,
        }),
      );
      // The type admits only "fenced"; an untyped caller is still checked at runtime.
      const action: string = receipt.action;
      return Promise.resolve(
        action === data.action &&
          data.binding.generation === receipt.generation &&
          data.binding.runtimeId === receipt.runtimeId &&
          data.binding.containerId === receipt.containerId &&
          data.binding.artifactHash === receipt.artifactHash &&
          data.image === this.#images.get(receipt.artifactHash),
      );
    } catch {
      return Promise.resolve(false);
    }
  }
}
