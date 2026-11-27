import { defineContract } from "../../protocol/contract.ts";
import { workInput, workBase, workGroups } from "../domain/public-model.ts";
export const workItemsContract = defineContract({
  id: "work-items.list.v1",
  input: workInput,
  base: workBase,
  groups: workGroups,
});
