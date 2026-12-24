import * as z from "zod";
import { catalogText as text } from "./public-model.ts";
export const authorizationSchema = z.strictObject({
  deliveryContext: z
    .strictObject({
      contextId: text(128),
      contextVersion: text(64),
      providerDestinationToken: text(512),
    })
    .nullable(),
});
export type AuthorizedCatalogContext = Readonly<z.infer<typeof authorizationSchema>>;
