import { connect, type TLSSocket } from "node:tls";
import { deserialize, serialize, type Document } from "bson";
import { certificateFailure, SourceFailure } from "../../application/source-failure.ts";
import { deferred, TaskFailure } from "../../application/task-boundary.ts";
import { outage, unusable } from "./failure.ts";

/** The only message format since MongoDB 5.1: a header, 4 bytes of flags and one document. */
const opMsg = 2013;
const headerBytes = 16;
const documentOffset = headerBytes + 5;
const maximumRequestBytes = 65536;

export interface MongodbAddress {
  readonly host: string;
  readonly port: number;
}
interface Exchange {
  readonly id: number;
  readonly maximumBytes: number;
  readonly resolve: (answer: Document) => void;
  readonly reject: (error: Error) => void;
}

/**
 * One TLS connection with at most one command at a time. The server ends a command before it
 * answers it, so `waiting` stays true until the answer to the last command begins to arrive.
 */
export class MongodbConnection {
  readonly ready: Promise<void>;
  /** Settles when the socket has closed, whoever closed it. */
  readonly ended: Promise<void>;
  readonly #socket: TLSSocket;
  #exchange: Exchange | undefined;
  #failure: Error | undefined;
  #chunks: Buffer[] = [];
  #received = 0;
  #length = 0;
  #requests = 0;
  #waiting = false;
  #truncated = false;
  #answer = deferred<undefined>();

  constructor({ host, port }: MongodbAddress, ca: string | undefined) {
    const opened = deferred<Error | undefined>();
    const closed = deferred<undefined>();
    const socket = connect({
      host,
      port,
      servername: host,
      minVersion: "TLSv1.2",
      rejectUnauthorized: true,
      ...(ca === undefined ? {} : { ca }),
    });
    this.#socket = socket;
    socket.setNoDelay(true);
    socket.once("secureConnect", () => opened.resolve(undefined));
    socket.on("error", (error) => {
      this.#fail(certificateFailure(error) ?? outage());
      opened.resolve(this.#failure);
    });
    socket.once("close", () => {
      this.#fail(outage());
      opened.resolve(this.#failure);
      closed.resolve(undefined);
    });
    socket.on("data", (chunk: Buffer) => {
      try {
        this.#push(chunk);
      } catch (error) {
        this.#fail(error instanceof SourceFailure ? error : unusable());
        socket.destroy();
      }
    });
    this.ended = closed.promise;
    this.ready = opened.promise.then((error) => {
      if (error) {
        throw error;
      }
    });
    // The owner may stop waiting for the opening; the failure is still kept for the next command.
    this.ready.catch(() => undefined);
  }

  /** A command was sent and nothing proves yet that the server has finished it. */
  waiting(): boolean {
    return this.#waiting;
  }
  /** An answer began to arrive and was never read to its end. */
  truncated(): boolean {
    return this.#truncated;
  }
  usable(): boolean {
    return this.#failure === undefined && this.#exchange === undefined;
  }
  /** Resolves when the answer to the last command has begun to arrive. */
  get answered(): Promise<undefined> {
    return this.#answer.promise;
  }

  /** The answer above `maximumBytes` is refused at its first bytes, and the connection closes. */
  send(command: Document, maximumBytes: number): Promise<Document> {
    return new Promise((resolve, reject) => {
      if (this.#failure || this.#exchange) {
        reject(this.#failure ?? new TaskFailure("INTERNAL_ERROR"));
        return;
      }
      const body = serialize(command);
      const length = documentOffset + body.length;
      if (length > maximumRequestBytes) {
        reject(unusable("MONGODB_REQUEST_TOO_LARGE"));
        return;
      }
      this.#requests = (this.#requests % 0x7fffffff) + 1;
      const head = Buffer.alloc(documentOffset);
      head.writeInt32LE(length, 0);
      head.writeInt32LE(this.#requests, 4);
      head.writeInt32LE(opMsg, 12);
      this.#exchange = { id: this.#requests, maximumBytes, resolve, reject };
      this.#answer = deferred();
      this.#waiting = true;
      this.#socket.write(Buffer.concat([head, body]));
    });
  }

  close(): Promise<void> {
    this.#fail(outage());
    this.#socket.destroy();
    return this.ended;
  }

  #push(chunk: Buffer): void {
    const exchange = this.#exchange;
    if (!exchange) {
      // Nothing was asked, or the last answer has already been refused.
      throw unusable();
    }
    this.#chunks.push(chunk);
    this.#received += chunk.length;
    if (this.#length === 0) {
      if (this.#received < headerBytes) {
        return;
      }
      const head = Buffer.concat(this.#chunks);
      this.#chunks = [head];
      const length = head.readInt32LE(0);
      if (
        length <= documentOffset ||
        head.readInt32LE(8) !== exchange.id ||
        head.readInt32LE(12) !== opMsg
      ) {
        throw unusable();
      }
      this.#length = length;
      this.#waiting = false;
      this.#truncated = true;
      this.#answer.resolve(undefined);
      if (length > exchange.maximumBytes) {
        throw new SourceFailure("invalid_response", "RESPONSE_LIMIT");
      }
    }
    if (this.#received < this.#length) {
      return;
    }
    const message = Buffer.concat(this.#chunks);
    // No flag was asked for: neither a checksum nor a second message may follow.
    if (this.#received > this.#length || message.readUInt32LE(headerBytes) !== 0) {
      throw unusable();
    }
    if (message[headerBytes + 4] !== 0) {
      throw unusable();
    }
    const answer = deserialize(message.subarray(documentOffset), { useBigInt64: true });
    this.#chunks = [];
    this.#received = 0;
    this.#length = 0;
    this.#exchange = undefined;
    this.#truncated = false;
    exchange.resolve(answer);
  }

  #fail(error: Error): void {
    this.#failure ??= error;
    this.#chunks = [];
    const exchange = this.#exchange;
    this.#exchange = undefined;
    exchange?.reject(this.#failure);
  }
}
