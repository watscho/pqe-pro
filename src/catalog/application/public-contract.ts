import { defineContract } from "../../protocol/contract.ts";
import {
  registeredCatalogInput,
  registeredProduct,
  catalogGroupSchemas,
} from "../domain/public-query.ts";
export const catalogContract = defineContract({
  id: "products.list.v1",
  input: registeredCatalogInput,
  base: registeredProduct,
  groups: catalogGroupSchemas,
});
