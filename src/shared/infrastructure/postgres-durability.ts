import * as z from "zod";

export const postgresDurabilitySchema = z.object({
  fsync: z.literal("on"),
  fullPageWrites: z.literal("on"),
  synchronousCommit: z.literal("on"),
});
export type PostgresDurability = Readonly<z.infer<typeof postgresDurabilitySchema>>;

export const durablePostgresConnectionOption = "-c synchronous_commit=on";
export const postgresDurabilityColumns =
  "current_setting('fsync') AS fsync,current_setting('full_page_writes') AS \"fullPageWrites\",current_setting('synchronous_commit') AS \"synchronousCommit\"";

/** Identity facts may accompany these fields; no unsafe setting is coerced into a guarantee. */
export function postgresDurabilityIsValid(raw: unknown): boolean {
  return postgresDurabilitySchema.safeParse(raw).success;
}
