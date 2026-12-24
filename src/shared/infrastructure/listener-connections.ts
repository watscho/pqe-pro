import type { IncomingMessage, ServerResponse } from "node:http";
import type { Server } from "node:https";
import type { Socket } from "node:net";

/** One full turn of the event loop: what has already reached this host is read meanwhile. */
const turn = () =>
  new Promise<void>((resolve) => {
    setImmediate(() => setImmediate(resolve));
  });

/**
 * Closes an HTTPS server without waiting for connections that carry no request.
 *
 * `server.close()` closes only the connections that are idle at that moment. It then waits until
 * the others time out: those that a client keeps open after its last answer and, before Node 26,
 * those that a browser, HTTP client or load balancer opened in advance and never used.
 */
export class ListenerConnections {
  readonly #server: Server;
  /** The TCP and the TLS side of each connection. */
  readonly #sockets = new Set<Socket>();
  #closing = false;
  constructor(server: Server) {
    this.#server = server;
    const own = (socket: Socket) => {
      this.#sockets.add(socket);
      socket.once("close", () => this.#sockets.delete(socket));
      if (this.#closing) {
        void turn().then(() => {
          this.#destroyUnused();
        });
      }
    };
    server.on("connection", own);
    server.on("secureConnection", own);
    server.on("request", ({ socket }: IncomingMessage, response: ServerResponse) => {
      response.once("finish", () => {
        if (this.#closing) {
          socket.destroySoon();
        }
      });
    });
  }
  /** Refuses new connections. Resolves when the running requests have been answered. */
  async close(): Promise<void> {
    this.#closing = true;
    // A request that has already arrived gets an answer instead of a reset connection.
    await turn();
    const closed = new Promise<void>((resolve, reject) =>
      this.#server.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      }),
    );
    this.#destroyUnused();
    await closed;
  }
  /** Cuts the running requests too. */
  destroy(): void {
    this.#server.closeAllConnections();
  }
  #destroyUnused(): void {
    for (const socket of this.#sockets) {
      if (socket.bytesRead === 0) {
        socket.destroy();
      }
    }
  }
}
