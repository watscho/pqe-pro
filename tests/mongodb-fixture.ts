// A scripted MongoDB member over TLS. It speaks the real message format and the server side of
// SCRAM-SHA-256; what a query does is written by the test. `tests/mongodb` covers real servers.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createServer, type TLSSocket } from "node:tls";
import { Binary, deserialize, ObjectId, serialize, UUID, type Document } from "bson";

const iterations = 4096;
export const password = randomBytes(24).toString("hex");
export const grant = (db: string, collection: string, actions = ["find", "listCollections"]) => ({
  resource: { db, collection },
  actions,
});

export interface Received {
  readonly connectionId: number;
  readonly requestId: number;
  readonly command: Document;
  /** Sends an answer; a buffer goes out as it is. */
  readonly answer: (answer: Document | Buffer) => void;
  readonly socket: TLSSocket;
  /** Runs when `killOp` names this command. */
  onKill: () => void;
}
export interface Script {
  hello?: Document;
  password?: string;
  grants?: Document[];
  collections?: string[];
  /** Whether `$currentOp` shows the running commands. */
  visible?: boolean;
  query?: (received: Received) => void;
}

export function envelope(document: Document, responseTo: number, length?: number): Buffer {
  const body = serialize(document);
  const head = Buffer.alloc(21);
  head.writeInt32LE(length ?? 21 + body.length, 0);
  head.writeInt32LE(responseTo, 8);
  head.writeInt32LE(2013, 12);
  return Buffer.concat([head, body]);
}
export const documents = (firstBatch: readonly Document[], id = 0n): Document => ({
  cursor: { firstBatch, id, ns: "shop.prices" },
  ok: 1,
});
export const refusal = (code: number, codeName: string): Document => ({
  ok: 0,
  code,
  codeName,
  errmsg: "secret of the server",
});

const hmac = (key: Buffer, text: string) => createHmac("sha256", key).update(text).digest();

export class ScriptedMember {
  readonly commands: Document[] = [];
  readonly running = new Map<number, Received>();
  script: Script;
  processId = new ObjectId();
  opened = 0;
  readonly #sockets = new Set<TLSSocket>();
  readonly #server;

  constructor(tls: { cert: string; key: string }, script: Script) {
    this.script = script;
    this.#server = createServer(tls, (socket) => {
      this.#serve(socket);
    });
  }

  get address(): string {
    return `localhost:${String((this.#server.address() as AddressInfo).port)}`;
  }
  get open(): number {
    return this.#sockets.size;
  }
  /** The names of all commands so far, without those of the sign-in. */
  get names(): string[] {
    return this.commands.map((command) => Object.keys(command)[0] ?? "");
  }
  listen(port = 0): Promise<void> {
    return new Promise((resolve) => {
      this.#server.listen(port, "localhost", resolve);
    });
  }
  async stop(): Promise<void> {
    for (const socket of this.#sockets) {
      socket.destroy();
    }
    await new Promise((resolve) => this.#server.close(resolve));
  }

  #serve(socket: TLSSocket): void {
    const connectionId = ++this.opened;
    let buffer = Buffer.alloc(0);
    let sign: { client: string; first: string } | undefined;
    this.#sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => this.#sockets.delete(socket));
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= buffer.readInt32LE(0)) {
        const length = buffer.readInt32LE(0);
        const requestId = buffer.readInt32LE(4);
        const command = deserialize(buffer.subarray(21, length));
        buffer = buffer.subarray(length);
        const answer = (value: Document | Buffer) => {
          this.running.delete(connectionId);
          socket.write(Buffer.isBuffer(value) ? value : envelope(value, requestId));
        };
        if ("saslStart" in command) {
          const client = Buffer.from((command.payload as Binary).buffer)
            .toString()
            .slice(3);
          const nonce = (client.split("r=")[1] ?? "") + randomBytes(12).toString("base64");
          const salt = randomBytes(16).toString("base64");
          sign = { client, first: `r=${nonce},s=${salt},i=${String(iterations)}` };
          answer({ ok: 1, conversationId: 1, done: false, payload: binary(sign.first) });
        } else if ("saslContinue" in command) {
          answer(this.#confirm(sign, Buffer.from((command.payload as Binary).buffer).toString()));
        } else {
          this.#answer({
            connectionId,
            requestId,
            command,
            answer,
            socket,
            onKill: () => undefined,
          });
        }
      }
    });
  }

  #confirm(sign: { client: string; first: string } | undefined, final: string): Document {
    const [bare = "", proof = ""] = final.split(",p=");
    const salt = /s=([^,]+)/u.exec(sign?.first ?? "")?.[1] ?? "";
    const secret = this.script.password ?? password;
    const salted = pbkdf2Sync(secret, Buffer.from(salt, "base64"), iterations, 32, "sha256");
    const text = `${sign?.client ?? ""},${sign?.first ?? ""},${bare}`;
    const clientKey = hmac(salted, "Client Key");
    const signature = hmac(createHash("sha256").update(clientKey).digest(), text);
    const expected = clientKey.map((byte, index) => byte ^ (signature[index] ?? 0));
    if (Buffer.from(proof, "base64").compare(expected) !== 0) {
      return refusal(18, "AuthenticationFailed");
    }
    const verifier = hmac(hmac(salted, "Server Key"), text).toString("base64");
    return { ok: 1, conversationId: 1, done: true, payload: binary(`v=${verifier}`) };
  }

  #answer(received: Received): void {
    const { command, connectionId, answer } = received;
    if ("hello" in command) {
      answer({
        ok: 1,
        isWritablePrimary: true,
        secondary: false,
        setName: "rs0",
        maxWireVersion: 25,
        connectionId,
        topologyVersion: { processId: this.processId, counter: 1n },
        ...this.script.hello,
      });
      return;
    }
    this.commands.push(command);
    const reads = "listCollections" in command || "aggregate" in command || "find" in command;
    if (this.script.hello?.secondary === true && reads && !("$readPreference" in command)) {
      answer(refusal(13435, "NotPrimaryNoSecondaryOk"));
      return;
    }
    if ("connectionStatus" in command) {
      const authenticatedUserPrivileges = this.script.grants ?? [grant("shop", "")];
      answer({ ok: 1, authInfo: { authenticatedUserPrivileges } });
    } else if ("listCollections" in command) {
      const wanted = (command.filter as { name: { $in: string[] } }).name.$in;
      const known = this.script.collections ?? wanted;
      answer(documents(wanted.filter((name) => known.includes(name)).map((name) => ({ name }))));
    } else if ("killOp" in command) {
      const target = this.running.get(Number(command.op) - 1000);
      answer(target ? { ok: 1 } : refusal(13, "Unauthorized"));
      target?.onKill();
    } else if ("killSessions" in command) {
      answer({ ok: 1 });
    } else if (command.aggregate === 1) {
      const wanted = (command.pipeline as { $match?: { connectionId: number } }[])[1]?.$match;
      const seen = this.script.visible !== false && this.running.has(wanted?.connectionId ?? 0);
      answer(documents(seen ? [{ opid: 1000 + (wanted?.connectionId ?? 0) }] : []));
    } else {
      this.running.set(connectionId, received);
      this.script.query?.(received);
    }
  }
}

const binary = (text: string) => new Binary(Buffer.from(text));
export { ObjectId, UUID };
