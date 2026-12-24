# Board: a minimal PQE application

A small but complete application on the `@pqe-pro` packages. It uses `createPqe()` and the mode `page`, which are not in 0.7.2 or earlier. For the published version, use [the example of 0.7.2](https://github.com/watscho/pqe-pro/tree/v0.7.2/examples/board).

A board query returns its items in the `initial` event; an optional, slower `activity` group follows in one `patch`, and `complete` closes the stream.

| File                     | Role                                                                                                                                                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/contract.ts`        | The public contract, shared by the server and every client.                                                                                                                                            |
| `src/catalog-service.ts` | A stand-in for an existing backend: a small HTTPS JSON service with a bearer token.                                                                                                                    |
| `src/engine.ts`          | The query definition and `createPqe()` with its source. Loaders reach the catalog service only through `context.call` on an `HttpSource` (`@pqe-pro/source-http`), which owns every request it starts. |
| `src/server.ts`          | Starts the catalog service and `pqe.listen()`, and closes both on `SIGTERM` or `SIGINT`.                                                                                                               |
| `src/client.ts`          | Runs the query from Node with the browser store (`@pqe-pro/browser`) and prints what arrived.                                                                                                          |
| `src/board.tsx`          | The React component (`@pqe-pro/react`). In a browser, serve it from the same origin as the query routes, for example behind the reverse proxy that terminates TLS for the query server.                |
| `src/render.tsx`         | Renders the component on the server, as a framework would before hydration.                                                                                                                            |
| `scripts/smoke.mjs`      | Starts the server with a throwaway certificate, runs the client and the render against it, and checks a clean drain.                                                                                   |

Identity is the simplest possible: every caller is an editor of one tenant. Admission is local to the process, the default of `createPqe()`. A real deployment takes identity from server-side authentication (a session of the request, or `OidcIdentityPort` from `@pqe-pro/oidc`) and shares capacity between processes with `@pqe-pro/coordination`. A PostgreSQL source (`@pqe-pro/source-postgres`) needs PostgreSQL 17 or 18 over TLS, a role without superuser or `BYPASSRLS`, and row-level security forced on the relations it reads; it is left out here so that the example needs no database.

## Run it

Node 22.12 or later and `openssl` on `PATH`.

```sh
npm install
npm run build
npm run smoke
```

To try it by hand, create a certificate for `127.0.0.1` and start the server:

```sh
openssl req -x509 -newkey rsa:2048 -nodes -days 7 \
  -subj /CN=127.0.0.1 -addext "subjectAltName=IP:127.0.0.1,DNS:localhost" \
  -keyout key.pem -out cert.pem
TLS_CERT_FILE=cert.pem TLS_KEY_FILE=key.pem npm start
```

Then, in another terminal:

```sh
NODE_EXTRA_CA_CERTS=cert.pem npm run client
curl --cacert cert.pem -H 'content-type: application/json' \
  -d '{"protocolVersion":1,"query":"boards.items.v1","input":{"board":"main","size":20},"defer":["activity"]}' \
  https://127.0.0.1:8443/v1/query/ndjson
```

In the repository, CI installs this example from the freshly packed tarballs instead of the registry and runs the smoke test on every supported Node line (`node scripts/test-example.mjs` at the repository root).
