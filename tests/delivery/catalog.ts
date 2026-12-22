import type { CatalogRepository } from "./repository.ts";
import type { Budgets, Metrics } from "./fixtures.ts";
import type { CatalogStatus } from "./status.ts";
import { FixtureCatalog } from "./fixture-catalog.ts";
import { PostgresExecutor } from "../postgres/reader.ts";
import { PostgresCatalog } from "../postgres/catalog.ts";
import type { PostgresConfig } from "../postgres/config.ts";

export interface CatalogRuntime {
  readonly repository: CatalogRepository;
  snapshot(): CatalogStatus;
  verify(): Promise<void>;
  reconcile(): Promise<boolean>;
  close(): Promise<void>;
}
export type CatalogFactory = (budgets: Budgets, metrics: Metrics) => CatalogRuntime;
export const fixtureCatalogFactory: CatalogFactory = (budgets, metrics) => {
  const repository = new FixtureCatalog(budgets.catalog, metrics);
  return {
    repository,
    snapshot: () => ({ kind: "fixture", activeOperations: repository.activeOperations }),
    verify: () => Promise.resolve(),
    reconcile: () => Promise.resolve(true),
    close: () => Promise.resolve(),
  };
};
export function postgresCatalogFactory(config: PostgresConfig): CatalogFactory {
  return (budgets, metrics) => {
    const executor = new PostgresExecutor(config, budgets.catalog, {
      max: budgets.catalog.capacity,
    });
    return {
      repository: new PostgresCatalog(executor, metrics),
      snapshot: () => executor.snapshot(),
      verify: () => executor.verify(),
      reconcile: () => executor.reconcile(),
      close: () => executor.close(),
    };
  };
}
