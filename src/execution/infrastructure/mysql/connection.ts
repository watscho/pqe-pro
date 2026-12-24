import { createRequire } from "node:module";
import { Socket, isIP } from "node:net";
import { createConnection, type Connection, type FieldPacket } from "mysql2";
import * as z from "zod";
import { SourceFailure } from "../../application/source-failure.ts";
import { deferred } from "../../application/task-boundary.ts";
import { MysqlPacketBudget } from "./packet-budget.ts";

const require = createRequire(import.meta.url);
z.object({ version: z.literal("3.26.1") }).parse(require("mysql2/package.json"));

const exchangeBytes = 65536;
export type MysqlParameter = string | number | boolean | null;

interface PacketParser {
  execute(frame: Buffer): void;
  hasPendingData(): boolean;
}

function packetParser(value: unknown): value is PacketParser {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "execute") === "function" &&
    typeof Reflect.get(value, "hasPendingData") === "function"
  );
}

/**
 * Codes that say that the account or the registered statement is wrong. A closed list: the SQLSTATE
 * classes also hold overload, such as `ER_TOO_MANY_USER_CONNECTIONS` in class 42.
 */
const accessMistakes: ReadonlySet<string> = new Set([
  "ER_ACCESS_DENIED_ERROR",
  "ER_COLUMNACCESS_DENIED_ERROR",
  "ER_DBACCESS_DENIED_ERROR",
  "ER_TABLEACCESS_DENIED_ERROR",
]);
const statementMistakes: ReadonlySet<string> = new Set([
  "ER_BAD_FIELD_ERROR",
  "ER_NON_UNIQ_ERROR",
  "ER_NO_SUCH_TABLE",
  "ER_PARSE_ERROR",
  "ER_WRONG_ARGUMENTS",
  "ER_WRONG_FIELD_WITH_GROUP",
]);

/**
 * Keeps the driver's SQL error code. A reason goes along only when the host is at fault. Statements
 * run prepared, so their messages quote the registered text and never a parameter; a refused access
 * names the account, so only its code goes on.
 */
export class MysqlServerFailure extends SourceFailure {
  readonly serverCode: string;

  constructor(serverCode: string, message: string) {
    const statement = statementMistakes.has(serverCode);
    if (statement || accessMistakes.has(serverCode)) {
      const reason = statement ? `${serverCode}: ${message.slice(0, 512)}` : serverCode;
      super("rejected", "UPSTREAM_ERROR", { cause: new Error(reason) });
    } else {
      super("server", "UPSTREAM_ERROR");
    }
    this.serverCode = serverCode;
  }
}

function driverFailure(error: unknown): Error {
  if (error instanceof SourceFailure) {
    return error;
  }
  if (error instanceof Error) {
    const code: unknown = Reflect.get(error, "code");
    const sqlState: unknown = Reflect.get(error, "sqlState");
    if (typeof sqlState === "string" && typeof code === "string" && /^ER_[A-Z0-9_]+$/u.test(code)) {
      return new MysqlServerFailure(code, error.message);
    }
  }
  return new SourceFailure("transport", "UPSTREAM_ERROR");
}

interface ConnectionOptions {
  readonly host: string;
  readonly port: number;
  readonly ca: string;
  readonly database: string;
  readonly user: string;
  readonly password: string;
  readonly connectTimeout: number;
}

/** One direct TLS session, one outstanding exchange, and explicit ownership of the raw socket. */
export class MysqlConnection {
  readonly #socket = new Socket();
  readonly #closed = deferred<undefined>();
  readonly #connection: Connection;
  readonly #budget: MysqlPacketBudget;
  #failure: Error | undefined;
  #closing = false;
  #rejectPending: ((error: Error) => void) | undefined;
  readonly ready: Promise<void>;

  constructor({ ca, ...options }: ConnectionOptions) {
    if (isIP(options.host)) {
      throw new Error("MYSQL_TLS_DNS_NAME_REQUIRED");
    }
    this.#connection = createConnection({
      ...options,
      stream: this.#socket,
      ssl: {
        ca,
        rejectUnauthorized: true,
        verifyIdentity: true,
        minVersion: "TLSv1.2",
      },
      charset: "UTF8MB4_BIN",
      compress: false,
      multipleStatements: false,
      flags: ["-LOCAL_FILES", "-MULTI_RESULTS", "-PS_MULTI_RESULTS"],
      disableEval: true,
      jsonStrings: true,
      dateStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
    });
    const parser: unknown = Reflect.get(this.#connection, "packetParser");
    if (!packetParser(parser)) {
      this.#connection.destroy();
      this.#socket.destroy();
      throw new Error("UNSUPPORTED_MYSQL_DRIVER_INTERNALS");
    }

    this.#budget = new MysqlPacketBudget(exchangeBytes, (frame) => parser.execute(frame));
    Reflect.set(this.#connection, "packetParser", {
      execute: (chunk: Buffer) => {
        try {
          this.#budget.push(chunk);
        } catch (error) {
          // Leave the worker socket owned until the independent cleanup path cancels it.
          this.#fail(driverFailure(error));
        }
      },
      hasPendingData: () => this.#budget.hasPendingData() || parser.hasPendingData(),
    });
    this.#connection.on("error", (error: unknown) => this.#fail(driverFailure(error)));
    this.#socket.once("close", () => {
      this.#fail(new SourceFailure("transport", "UPSTREAM_ERROR"));
      this.#closed.resolve(undefined);
    });
    this.ready = this.#exchange<undefined>((complete) => {
      this.#connection.connect((error) => complete(error, undefined));
      this.#socket.connect(options.port, options.host);
    });
  }

  get threadId(): number {
    return this.#connection.threadId;
  }

  close(): Promise<void> {
    if (!this.#closing) {
      this.#closing = true;
      this.#fail(new SourceFailure("transport", "UPSTREAM_ERROR"));
      this.#connection.destroy();
      this.#socket.destroy();
    }
    return this.#closed.promise;
  }

  query(sql: string): Promise<unknown> {
    return this.#exchange((complete) => {
      this.#connection.query(sql, (error, rows) => complete(error, rows));
    });
  }

  select(
    sql: string,
    parameters: MysqlParameter[],
    consume: (row: unknown) => void,
  ): Promise<void> {
    return this.#exchange<undefined>((complete) => {
      let names: string[] | undefined;
      const command = this.#connection.execute({ sql, rowsAsArray: true }, parameters);
      // In event mode mysql2 does not append result rows to its internal result arrays.
      command.on("fields", (fields: FieldPacket[] | undefined, index: number) => {
        if (index !== 0 || !fields?.length || names) {
          const cause = new Error("EXPECTED_ONE_RESULT_SET");
          this.#fail(new SourceFailure("invalid_response", "INVALID_RESULT", { cause }));
          return;
        }
        names = fields.map((field) => field.name);
        if (new Set(names).size !== names.length) {
          const cause = new Error("DUPLICATE_COLUMN_NAME");
          this.#fail(new SourceFailure("invalid_response", "INVALID_RESULT", { cause }));
        }
      });
      command.on("result", (row: unknown) => {
        try {
          if (!names || !Array.isArray(row) || row.length !== names.length) {
            throw new SourceFailure("invalid_response", "INVALID_RESULT");
          }
          consume(Object.fromEntries(names.map((name, index) => [name, row[index]])));
        } catch (error) {
          this.#fail(driverFailure(error));
        }
      });
      command.on("error", (error: unknown) => complete(error, undefined));
      command.once("end", () => complete(null, undefined));
    });
  }

  #fail(error: Error): void {
    this.#failure ??= error;
    this.#budget.discard();
    const reject = this.#rejectPending;
    this.#rejectPending = undefined;
    reject?.(this.#failure);
  }

  #exchange<T>(send: (complete: (error: unknown, value: T) => void) => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.#failure || this.#rejectPending) {
        reject(this.#failure ?? new SourceFailure("transport", "UPSTREAM_ERROR"));
        return;
      }
      this.#budget.reset();
      const failed = (error: Error) => reject(error);
      this.#rejectPending = failed;
      const complete = (error: unknown, value: T) => {
        if (this.#rejectPending !== failed) {
          return;
        }
        this.#rejectPending = undefined;
        if (error) {
          reject(driverFailure(error));
        } else {
          resolve(value);
        }
      };
      try {
        send(complete);
      } catch (error) {
        complete(error, undefined as T);
      }
    });
  }
}
