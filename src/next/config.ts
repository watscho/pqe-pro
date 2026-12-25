/**
 * For `serverExternalPackages` in `next.config`: the PQE packages that Next.js must not bundle.
 * They belong together. Two copies of the core do not recognize each other's errors, and a bundled
 * PostgreSQL source does not find its driver.
 */
export const serverPackages: readonly string[] = Object.freeze([
  "@pqe-pro/core",
  "@pqe-pro/node",
  "@pqe-pro/oidc",
  "@pqe-pro/source-postgres",
  "@pqe-pro/source-http",
  "@pqe-pro/source-grpc",
  "@pqe-pro/source-redis",
  "@pqe-pro/source-mysql",
  "@pqe-pro/source-mongodb",
  "@pqe-pro/coordination",
  "@pqe-pro/provider-http",
]);
