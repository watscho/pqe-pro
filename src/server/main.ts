import { createSimulator } from "./simulator.ts";
import { createApplication } from "./app.ts";
import { loadPostgresConfig } from "../catalog/infrastructure/postgres-config.ts";
import { fixtureCatalogFactory, postgresCatalogFactory } from "./catalog-runtime.ts";
import { installGracefulShutdown } from "./lifecycle.ts";

const appPort = Number(process.env.PQE_APP_PORT ?? 9081);
const sourcePort = Number(process.env.PQE_SOURCE_PORT ?? 9082);
if (
  ![appPort, sourcePort].every(
    (port) => Number.isSafeInteger(port) && port > 1024 && port < 65536,
  ) ||
  appPort === sourcePort
) {
  throw new Error("INVALID_PORTS");
}
const simulator = createSimulator();
const mode = process.env.PQE_CATALOG ?? "postgres";
if (mode !== "postgres" && mode !== "fixture") {
  throw new Error("INVALID_CATALOG_MODE");
}
const catalogFactory =
  mode === "fixture" ? fixtureCatalogFactory : postgresCatalogFactory(await loadPostgresConfig());
const app = createApplication(simulator, `http://127.0.0.1:${sourcePort}`, { catalogFactory });
await app.verify();
simulator.server.listen(sourcePort, "127.0.0.1");
app.server.listen(appPort, "127.0.0.1", () =>
  process.stdout.write(
    `[pqe] app http://127.0.0.1:${appPort}; ${mode} catalog; HTTP simulator ${sourcePort}; trusted lab identity\n`,
  ),
);
for (const server of [app.server, simulator.server]) {
  server.on("error", (error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
    app.server.close();
    simulator.server.close();
  });
}
installGracefulShutdown(app, simulator);
