import { randomUUID } from "node:crypto";
import { Binary, ObjectId, UUID, type Document } from "bson";
import * as z from "zod";
import { untilAborted } from "../../application/task-boundary.ts";
import { MongodbConnection, type MongodbAddress } from "./connection.ts";
import { MongodbRefusal, outage, refused, unusable } from "./failure.ts";
import type { ScramAccount } from "./scram.ts";

export const maximumAnswerBytes = 65536;
/** The grants of one user; many single collections make a long list. */
const maximumGrantBytes = 262144;
/** MongoDB 7.0. */
const oldestWireVersion = 21;

const processSchema = z.object({ processId: z.instanceof(ObjectId) });
const helloSchema = z.object({
  isWritablePrimary: z.boolean(),
  secondary: z.boolean().optional(),
  setName: z.string().optional(),
  maxWireVersion: z.number().int(),
  connectionId: z.union([z.number().int(), z.bigint()]).transform(Number),
  topologyVersion: processSchema,
});
const saslSchema = z.object({
  conversationId: z.number().int(),
  payload: z.instanceof(Binary).transform((payload) => Buffer.from(payload.buffer)),
  done: z.boolean(),
});
const grantSchema = z.object({
  authInfo: z.object({
    authenticatedUserPrivileges: z.array(
      z.object({ resource: z.record(z.string(), z.unknown()), actions: z.array(z.string()) }),
    ),
  }),
});
const operationsSchema = z.object({
  cursor: z.object({
    firstBatch: z.array(z.object({ opid: z.union([z.number(), z.bigint(), z.string()]) })),
  }),
});
const namesSchema = z.object({
  cursor: z.object({ firstBatch: z.array(z.object({ name: z.string() })) }),
});

/** Enough of the actions of `readWrite`, `dbAdmin` and `userAdmin` to recognise each of them. */
const writing: ReadonlySet<string> = new Set([
  "anyAction",
  "collMod",
  "createCollection",
  "createIndex",
  "createUser",
  "dropCollection",
  "dropDatabase",
  "grantRole",
  "insert",
  "remove",
  "update",
]);

export interface MongodbAccess {
  readonly database: string;
  /** Collections that hold or show the data of other tenants of the same database. */
  readonly forbidden: ReadonlySet<string>;
  readonly shared: boolean;
}
export interface MongodbLogin {
  readonly address: MongodbAddress;
  readonly ca: string | undefined;
  readonly account: ScramAccount;
  readonly authDatabase: string;
  readonly replicaSet: string | undefined;
  readonly role: "primary" | "secondary" | "any";
}

/** A signed-in connection and the identity that the server gave it. */
export class MongodbSession {
  readonly connection: MongodbConnection;
  readonly login: MongodbLogin;
  /** The running server process; a restart gives it another one. */
  readonly processId: string;
  readonly connectionId: number;
  readonly #id = { id: new UUID(randomUUID()) };
  #calls = 0;
  #cursor = false;
  #last: Promise<unknown> = Promise.resolve();

  private constructor(
    connection: MongodbConnection,
    login: MongodbLogin,
    hello: z.infer<typeof helloSchema>,
  ) {
    this.connection = connection;
    this.login = login;
    this.processId = hello.topologyVersion.processId.toHexString();
    this.connectionId = hello.connectionId;
  }

  /** Returns `undefined` if the member does not have the wanted role. A failure leaves no socket. */
  static async open(login: MongodbLogin, signal: AbortSignal): Promise<MongodbSession | undefined> {
    signal.throwIfAborted();
    const connection = new MongodbConnection(login.address, login.ca);
    let session: MongodbSession | undefined;
    try {
      await untilAborted(connection.ready, signal);
      const hello = await greet(connection, login, signal);
      const fits =
        login.role === "any" ||
        (login.role === "primary" ? hello.isWritablePrimary : hello.secondary === true);
      if (fits) {
        await signIn(connection, login, signal);
        session = new MongodbSession(connection, login, hello);
      }
      return session;
    } finally {
      if (!session) {
        await connection.close();
      }
    }
  }

  /** Names this use of the connection, so two calls on it are two different resources. */
  identity(): Readonly<Record<string, string | number>> {
    this.#calls++;
    return Object.freeze({
      processId: this.processId,
      connectionId: this.connectionId,
      call: this.#calls,
    });
  }

  /** Runs one command. `label` names it in the reason of a refusal. */
  async run(
    command: Document,
    database: string,
    label: string,
    maximumBytes = maximumAnswerBytes,
  ): Promise<Document> {
    // A secondary refuses to read without this, also when it is asked for its running commands.
    const preference = this.login.role !== "primary" && {
      $readPreference: { mode: "secondaryPreferred" },
    };
    const sent = this.connection.send(
      { ...command, ...preference, lsid: this.#id, $db: database },
      maximumBytes,
    );
    // The caller may stop waiting; what the answer says about a cursor is noted all the same.
    const noted = sent.then((answer) => {
      const cursor: unknown = answer.cursor;
      if (typeof cursor === "object" && cursor !== null) {
        this.#cursor =
          BigInt(z.union([z.bigint(), z.int()]).parse(Reflect.get(cursor, "id"))) !== 0n;
      }
      return answer;
    });
    this.#last = noted.catch(() => undefined);
    return accepted(await noted, label);
  }

  /** What the last command may have left on the server; `cursor` holds no processor time. */
  remainder(): "none" | "command" | "cursor" {
    if (this.connection.waiting()) {
      return "command";
    }
    return this.#cursor || this.connection.truncated() ? "cursor" : "none";
  }
  /** Resolves when the last answer was read completely or the connection failed. */
  async read(): Promise<void> {
    await this.#last;
  }

  /** The reason why this user must not read for its tenant, if there is one. */
  async excess({ database, forbidden, shared }: MongodbAccess): Promise<string | undefined> {
    const answer = await this.run(
      { connectionStatus: 1, showPrivileges: true },
      "admin",
      "connectionStatus",
      maximumGrantBytes,
    );
    const { authInfo } = understood(grantSchema, answer);
    for (const { resource, actions } of authInfo.authenticatedUserPrivileges) {
      const { db, collection } = resource;
      if (db !== database || typeof collection !== "string") {
        return "reads outside its database";
      }
      const action = actions.find((name) => writing.has(name));
      if (action !== undefined) {
        return `may ${action}`;
      }
      if (shared && actions.includes("find") && (collection === "" || forbidden.has(collection))) {
        return "reads the documents of other tenants";
      }
    }
    return undefined;
  }

  /** The names among `wanted` that this user cannot see. A misspelled name would only look empty. */
  async missing(wanted: readonly string[], database: string, maxTimeMS: number) {
    const answer = await this.run(
      {
        listCollections: 1,
        filter: { name: { $in: wanted } },
        nameOnly: true,
        authorizedCollections: true,
        cursor: { batchSize: wanted.length + 1 },
        maxTimeMS,
      },
      database,
      "listCollections",
    );
    const names = new Set(
      understood(namesSchema, answer).cursor.firstBatch.map(({ name }) => name),
    );
    return wanted.filter((name) => !names.has(name));
  }

  /** The commands that the server is running for another connection of the same user. */
  async operationsOf({ connectionId }: MongodbSession): Promise<readonly unknown[]> {
    const answer = await this.run(
      {
        aggregate: 1,
        pipeline: [
          { $currentOp: { allUsers: false, idleSessions: false } },
          { $match: { connectionId, active: true } },
          { $project: { opid: 1 } },
          { $limit: 8 },
        ],
        cursor: { batchSize: 16 },
      },
      "admin",
      "currentOp",
    );
    return understood(operationsSchema, answer).cursor.firstBatch.map(({ opid }) => opid);
  }

  /** A command that has just ended is refused like one of another user, so refusals say nothing. */
  async kill(operation: unknown): Promise<void> {
    await this.connection.send({ killOp: 1, op: operation, $db: "admin" }, maximumAnswerBytes);
  }

  /** Ends the cursors that an unfinished answer of `session` may have left on the server. */
  async release(session: MongodbSession): Promise<void> {
    await this.run({ killSessions: [session.#id] }, "admin", "killSessions");
    session.#cursor = false;
  }
}

function accepted(answer: Document, label: string): Document {
  if (answer.ok !== 1) {
    throw new MongodbRefusal(answer, label);
  }
  return answer;
}
function understood<T>(schema: z.ZodType<T>, answer: Document): T {
  const parsed = schema.safeParse(answer);
  if (!parsed.success) {
    throw unusable();
  }
  return parsed.data;
}

async function greet(
  connection: MongodbConnection,
  { replicaSet }: MongodbLogin,
  signal: AbortSignal,
): Promise<z.infer<typeof helloSchema>> {
  const client = {
    application: { name: "pqe" },
    driver: { name: "pqe-source-mongodb", version: "1" },
    os: { type: process.platform },
  };
  const answer = accepted(
    await untilAborted(
      connection.send({ hello: 1, client, $db: "admin" }, maximumAnswerBytes),
      signal,
    ),
    "hello",
  );
  if (answer.msg === "isdbgrid") {
    throw refused("MONGODB_SHARDED_CLUSTER");
  }
  const hello = helloSchema.safeParse(answer);
  if (!hello.success || hello.data.maxWireVersion < oldestWireVersion) {
    throw refused("MONGODB_SERVER_UNSUPPORTED");
  }
  const { setName, isWritablePrimary } = hello.data;
  // A member that is still starting has neither a name nor a role; the caller asks the next one.
  if (
    replicaSet !== undefined &&
    setName !== replicaSet &&
    (setName !== undefined || isWritablePrimary)
  ) {
    throw refused("MONGODB_REPLICA_SET_DIFFERS");
  }
  return hello.data;
}

async function signIn(
  connection: MongodbConnection,
  { account, authDatabase }: MongodbLogin,
  signal: AbortSignal,
): Promise<void> {
  const step = async (command: Document) =>
    understood(
      saslSchema,
      accepted(
        await untilAborted(
          connection.send({ ...command, $db: authDatabase }, maximumAnswerBytes),
          signal,
        ),
        "sign-in",
      ),
    );
  const exchange = account.begin();
  const first = await step({
    saslStart: 1,
    mechanism: "SCRAM-SHA-256",
    payload: new Binary(Buffer.from(exchange.first)),
    options: { skipEmptyExchange: true },
  });
  const proof = await untilAborted(exchange.prove(first.payload.toString()), signal);
  if (!proof) {
    throw outage();
  }
  const last = await step({
    saslContinue: 1,
    conversationId: first.conversationId,
    payload: new Binary(Buffer.from(proof.final)),
  });
  if (!last.done || !proof.confirms(last.payload.toString())) {
    throw refused("MONGODB_SERVER_UNKNOWN");
  }
}
