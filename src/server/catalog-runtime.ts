import type { CatalogRepository } from "../catalog/application/ports.ts";
import type { Budgets, Metrics } from "../execution/application/ports.ts";
import type { CatalogStatus } from "../protocol/lab.ts";
import { FixtureCatalog } from "../catalog/infrastructure/fixture-catalog.ts";
import { PostgresExecutor } from "../catalog/infrastructure/postgres-executor.ts";
import { PostgresCatalog } from "../catalog/infrastructure/postgres-catalog.ts";
import type { PostgresConfig } from "../catalog/infrastructure/postgres-config.ts";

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
