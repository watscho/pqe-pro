import * as z from "zod";
import {
  authorityCommandDiagnosticSchema,
  authorityErrorCodeSchema,
} from "../execution/application/authority-error.ts";

const authority = z
  .strictObject({
    disposition: z.enum(["not_started", "uncertain"]),
    code: authorityErrorCodeSchema,
    diagnostic: authorityCommandDiagnosticSchema.readonly().nullable(),
  })
  .readonly();

/** One server-only failure record; no upstream bodies, credentials or metric labels. */
export const preDispatchDebtSchema = z
  .strictObject({
    requestId: z.string().regex(/^[a-zA-Z0-9._:-]{1,64}$/u),
    operationId: z.string().regex(/^[a-zA-Z0-9._:-]{1,256}$/u),
    sourceId: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/u),
    kind: z.enum(["identity", "authorization", "root", "group", "startup", "cancel", "probe"]),
    branch: z.enum(["begin_unconfirmed", "late_begin_settlement_unconfirmed"]),
    receiptKnown: z.boolean(),
    authority: authority.nullable(),
  })
  .refine((record) => record.operationId.startsWith(`${record.requestId}:`))
  .refine(
    (record) => record.receiptKnown === (record.branch === "late_begin_settlement_unconfirmed"),
  )
  .refine(
    (record) =>
      record.branch !== "begin_unconfirmed" || record.authority?.disposition !== "not_started",
  )
  .readonly();

export type PreDispatchDebt = z.infer<typeof preDispatchDebtSchema>;
