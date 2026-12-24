import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHmac, timingSafeEqual, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { PublicRuntimeReceiptVerifier } from "./runtime-receipt.ts";
import * as z from "zod";
import type {
  RuntimeBinding,
  RuntimeFencer,
  RuntimeReceipt,
} from "../../application/distributed-ports.ts";
import { parseBoundedJson } from "../../../shared/application/bounded-json.ts";
import type { FencingJournal } from "./fencing-journal.ts";
const execute = promisify(execFile);
const localTargetSchema = z.strictObject({
  endpoint: z
    .string()
    .max(512)
    .regex(/^unix:\/\/\/[^\s]+$/u)
    .refine((value) =>
      Array.from(value).every(
        (character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
      ),
    ),
  runtimeId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9:_-]+$/u),
});
export type DockerRuntimeTarget = Readonly<z.infer<typeof localTargetSchema>>;
const bindingSchema = z.strictObject({
  generation: z.uuid(),
  runtimeId: z.string().min(1).max(128),
  containerId: z.string().regex(/^[a-f0-9]{64}$/u),
  artifactHash: z.string().regex(/^[a-f0-9]{64}$/u),
});
const evidenceSchema = z.strictObject({
  version: z.literal(1),
  binding: bindingSchema,
  action: z.literal("fenced"),
  image: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  exitCode: z.number().int(),
  finishedAt: z.string().min(1).max(64),
  removed: z.literal(true),
});
const containerSchema = z
  .array(
    z.object({
      Id: z.string(),
      Image: z.string(),
      Config: z.object({ Labels: z.record(z.string(), z.string()) }),
      HostConfig: z.object({ RestartPolicy: z.object({ Name: z.literal("no") }) }),
      State: z.object({
        Running: z.boolean(),
        Pid: z.number().int().nonnegative(),
        ExitCode: z.number().int(),
        FinishedAt: z.string(),
      }),
    }),
  )
  .length(1);

/** A successful Docker wait still requires a consistent final inspection. */
export function confirmedRuntimeExit(
  stopped: Pick<z.infer<typeof containerSchema>[number], "Image" | "State">,
) {
  if (
    stopped.State.Running ||
    stopped.State.Pid !== 0 ||
    !stopped.State.FinishedAt ||
    stopped.State.FinishedAt.startsWith("0001")
  ) {
    throw new Error("RUNTIME_EXIT_UNCONFIRMED");
  }
  return {
    image: stopped.Image,
    exitCode: stopped.State.ExitCode,
    finishedAt: stopped.State.FinishedAt,
  };
}

/** Trusted owner port. Never expose Docker access or a raw receipt-signing API to workers or public HTTP. */
export class DockerRuntimeFencer implements RuntimeFencer {
  #key: Buffer;
  #signingKey: ReturnType<typeof createPrivateKey>;
  #verifier: PublicRuntimeReceiptVerifier;
  #images: ReadonlyMap<string, string>;
  #journal: FencingJournal;
  #target: DockerRuntimeTarget | undefined;
  #pending = new Map<
    string,
    { readonly binding: RuntimeBinding; readonly promise: Promise<RuntimeReceipt> }
  >();
  constructor(
    key: Uint8Array,
    images: ReadonlyMap<string, string>,
    journal: FencingJournal,
    target?: DockerRuntimeTarget,
  ) {
    if (key.byteLength !== 32 || !images.size) {
      throw new Error("INVALID_FENCER_CONFIGURATION");
    }
    this.#journal = journal;
    this.#target =
      target === undefined ? undefined : Object.freeze(localTargetSchema.parse(target));
    this.#key = Buffer.from(key);
    this.#signingKey = createPrivateKey({
      key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), this.#key]),
      format: "der",
      type: "pkcs8",
    });
    this.#verifier = new PublicRuntimeReceiptVerifier(this.publicKey(), images);
    this.#images = new Map(images);
  }
  async #docker(args: readonly string[]): Promise<string> {
    try {
      if (
        this.#target !== undefined &&
        [
          "DOCKER_HOST",
          "DOCKER_CONTEXT",
          "DOCKER_TLS_VERIFY",
          "DOCKER_CERT_PATH",
          "DOCKER_CONFIG",
          "DOCKER_TLS",
          "DOCKER_API_VERSION",
          "DOCKER_CUSTOM_HEADERS",
        ].some((name) => Object.hasOwn(process.env, name))
      ) {
        throw new Error("FENCER_AMBIENT_DOCKER_OVERRIDE");
      }
      const command =
        this.#target === undefined ? [...args] : ["--host", this.#target.endpoint, ...args];
      return (
        await execute("docker", command, {
          encoding: "utf8",
          timeout: 15000,
          maxBuffer: 1024 * 1024,
        })
      ).stdout.trim();
    } catch {
      throw new Error("DOCKER_FENCING_OPERATION_UNCONFIRMED");
    }
  }
  publicKey(): string {
    return createPublicKey(this.#signingKey).export({ type: "spki", format: "pem" }).toString();
  }
  async runtimeId(): Promise<string> {
    const id = z
      .string()
      .min(1)
      .max(128)
      .parse(await this.#docker(["info", "--format", "{{.ID}}"]));
    if (this.#target !== undefined && id !== this.#target.runtimeId) {
      throw new Error("FOREIGN_DOCKER_RUNTIME");
    }

    return id;
  }
  async #inspect(binding: RuntimeBinding) {
    if ((await this.runtimeId()) !== binding.runtimeId) {
      throw new Error("FOREIGN_DOCKER_RUNTIME");
    }
    const container = containerSchema.parse(
      parseBoundedJson(await this.#docker(["inspect", binding.containerId]), {
        maxDepth: 12,
        maxKeys: 4096,
        maxArrayItems: 200,
      }),
    )[0];
    if (
      container?.Id !== binding.containerId ||
      container.Image !== this.#images.get(binding.artifactHash) ||
      container.Config.Labels["org.pqe.project"] !== "progressive-query-engine" ||
      container.Config.Labels["org.pqe.role"] !== "pro-worker" ||
      container.Config.Labels["org.pqe.generation"] !== binding.generation ||
      container.Config.Labels["org.pqe.artifact"] !== binding.artifactHash
    ) {
      throw new Error("FOREIGN_OR_UNTRUSTED_CONTAINER");
    }
    return container;
  }
  fence(raw: RuntimeBinding): Promise<RuntimeReceipt> {
    const binding = bindingSchema.parse(raw);
    if (this.#target !== undefined && binding.runtimeId !== this.#target.runtimeId) {
      return Promise.reject(new Error("FOREIGN_DOCKER_RUNTIME"));
    }

    const previous = this.#pending.get(binding.containerId);
    if (previous) {
      if (
        previous.binding.generation !== binding.generation ||
        previous.binding.runtimeId !== binding.runtimeId ||
        previous.binding.artifactHash !== binding.artifactHash
      ) {
        return Promise.reject(new Error("FOREIGN_FENCING_REQUEST"));
      }
      return previous.promise;
    }
    if (this.#pending.size >= 8) {
      return Promise.reject(new Error("FENCER_ADMISSION_EXHAUSTED"));
    }
    const operation = this.#fence(binding).finally(() => {
      this.#pending.delete(binding.containerId);
    });
    this.#pending.set(binding.containerId, { binding, promise: operation });
    return operation;
  }
  async #fence(binding: RuntimeBinding): Promise<RuntimeReceipt> {
    const previous = await this.#journal.read(binding);
    if (previous?.phase === "complete") {
      if (!(await this.verify(previous.receipt))) {
        throw new Error("FENCING_RECORD_SIGNATURE_INVALID");
      }
      return previous.receipt;
    }
    let exit;
    if (previous?.phase === "exited") {
      if ((await this.runtimeId()) !== binding.runtimeId) {
        throw new Error("FOREIGN_DOCKER_RUNTIME");
      }
      const remaining = await this.#docker([
        "ps",
        "-a",
        "--no-trunc",
        "--filter",
        `id=${binding.containerId}`,
        "--format",
        "{{.ID}}",
      ]);
      if (!remaining) {
        exit = previous.exit;
      }
    }
    if (!exit) {
      const container = await this.#inspect(binding);
      await this.#journal.write({ phase: "intent", binding });
      if (container.State.Running) {
        await this.#docker(["kill", "--signal", "KILL", binding.containerId]);
      }
      await this.#docker(["wait", binding.containerId]);
      exit = confirmedRuntimeExit(await this.#inspect(binding));
      await this.#journal.write({ phase: "exited", binding, exit });
      await this.#docker(["rm", binding.containerId]);
    }
    const body = Buffer.from(
      JSON.stringify(
        evidenceSchema.parse({ version: 1, binding, action: "fenced", ...exit, removed: true }),
      ),
    ).toString("base64url");
    const proof = `v2.${body}.${sign(null, Buffer.from(body), this.#signingKey).toString("base64url")}`;
    const receipt: RuntimeReceipt = Object.freeze({ ...binding, action: "fenced", proof });
    await this.#journal.write({ phase: "complete", binding, receipt });
    return receipt;
  }
  verify(receipt: RuntimeReceipt): Promise<boolean> {
    if (receipt.proof.startsWith("v2.")) {
      return this.#verifier.verify(receipt);
    }
    try {
      const binding = bindingSchema.parse({
        generation: receipt.generation,
        runtimeId: receipt.runtimeId,
        containerId: receipt.containerId,
        artifactHash: receipt.artifactHash,
      });
      // The type admits only "fenced"; an untyped caller is still checked at runtime.
      const action: string = receipt.action;
      if (
        action !== "fenced" ||
        receipt.proof.length > 4096 ||
        !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(receipt.proof)
      ) {
        return Promise.resolve(false);
      }
      const [body, signature] = receipt.proof.split(".");
      if (!body || !signature) {
        return Promise.resolve(false);
      }
      const actual = Buffer.from(signature, "base64url");
      const expected = createHmac("sha256", this.#key).update(body).digest();
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        return Promise.resolve(false);
      }
      const evidence = evidenceSchema.parse(
        parseBoundedJson(Buffer.from(body, "base64url").toString("utf8"), {
          maxDepth: 6,
          maxKeys: 32,
          maxArrayItems: 16,
        }),
      );
      return Promise.resolve(
        JSON.stringify(evidence.binding) === JSON.stringify(binding) &&
          evidence.image === this.#images.get(binding.artifactHash),
      );
    } catch {
      return Promise.resolve(false);
    }
  }
}
