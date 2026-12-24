import * as z from "zod";
import {
  telemetryPhases,
  telemetryOutcomes,
  telemetryReasons,
} from "../execution/application/generic-contracts.ts";
export const phaseRecordSchema = z
  .strictObject({
    requestId: z.string().regex(/^[a-zA-Z0-9._:-]{1,64}$/u),
    operationId: z
      .string()
      .regex(/^[a-zA-Z0-9._:-]{1,256}$/u)
      .nullable(),
    phase: z.enum(telemetryPhases),
    kind: z.enum([
      "identity",
      "authorization",
      "root",
      "group",
      "startup",
      "cancel",
      "probe",
      "request",
      "transport",
      "cleanup",
    ]),
    outcome: z.enum(telemetryOutcomes),
    reason: z.enum(telemetryReasons),
    elapsedMs: z.number().min(0).max(86400000),
    amount: z.number().int().min(0).max(1048576),
  })
  .refine((record) => {
    const sourceKinds = [
      "identity",
      "authorization",
      "root",
      "group",
      "startup",
      "cancel",
      "probe",
    ];
    if (
      [
        "source_queue",
        "source_reservation",
        "source_intent_ack",
        "source_acquired_ack",
        "source_settle_ack",
        "source_dispatch",
        "remote_unknown",
      ].includes(record.phase) &&
      !sourceKinds.includes(record.kind)
    ) {
      return false;
    }
    if (
      [
        "preparation_admission",
        "preparation_envelope",
        "preparation_identity",
        "preparation",
        "execution_admission",
        "publication",
      ].includes(record.phase) &&
      record.kind !== "request"
    ) {
      return false;
    }
    if (
      [
        "initial_write",
        "writer_accepted",
        "writer_write",
        "writer_buffer",
        "interruption",
      ].includes(record.phase) &&
      record.kind !== "transport"
    ) {
      return false;
    }
    if (
      ["cleanup", "cancellation_cleanup", "late_cleanup"].includes(record.phase) &&
      record.kind !== "cleanup"
    ) {
      return false;
    }
    if (record.phase === "initial_enqueue" && record.kind !== "root") {
      return false;
    }
    if (record.phase === "loader" && record.kind !== "root" && record.kind !== "group") {
      return false;
    }
    if (record.phase === "cell_outcome") {
      if (
        record.kind !== "group" ||
        (record.outcome === "ready" && record.reason !== "none") ||
        (record.outcome === "unavailable" &&
          !["not_found", "not_applicable"].includes(record.reason)) ||
        (record.outcome === "skipped" &&
          !["overloaded", "feature_disabled", "circuit_open"].includes(record.reason)) ||
        (record.outcome === "error" &&
          [
            "none",
            "not_found",
            "not_applicable",
            "overloaded",
            "rate_limited",
            "feature_disabled",
            "circuit_open",
          ].includes(record.reason))
      ) {
        return false;
      }
      return (
        ["ready", "unavailable", "error", "skipped"].includes(record.outcome) &&
        record.amount >= 1 &&
        record.amount <= 200
      );
    }
    if (record.phase === "group_outcome") {
      return (
        record.kind === "group" &&
        ["success", "failed"].includes(record.outcome) &&
        (record.outcome === "success" ? record.reason === "none" : record.reason !== "none") &&
        record.amount === 1
      );
    }
    if (record.phase === "writer_buffer") {
      return record.outcome === "observed" && record.reason === "none";
    }
    if (record.phase === "writer_accepted" || record.phase === "publication") {
      return (
        record.outcome === "accepted" &&
        record.reason === "none" &&
        record.amount > 0 &&
        record.amount <= 524288
      );
    }
    if (record.phase === "initial_enqueue" || record.phase === "initial_write") {
      return record.outcome === "accepted" && record.reason === "none" && record.amount === 0;
    }
    if (record.phase === "source_dispatch") {
      return record.outcome === "observed" && record.reason === "none" && record.amount === 1;
    }
    if (record.phase === "remote_unknown") {
      return (
        record.outcome === "observed" && record.reason === "remote_unknown" && record.amount === 1
      );
    }
    if (
      record.phase === "cleanup" ||
      record.phase === "cancellation_cleanup" ||
      record.phase === "late_cleanup"
    ) {
      return (
        ["released", "quarantined"].includes(record.outcome) &&
        (record.outcome === "released"
          ? record.reason === "none"
          : ["transport_missing", "physical_debt", "deadline", "other"].includes(record.reason)) &&
        record.amount === 0
      );
    }
    if (record.phase === "interruption" || record.phase === "protocol_fault") {
      return ["failed", "cancelled"].includes(record.outcome) && record.amount === 1;
    }
    if (record.outcome === "success" && record.reason !== "none") {
      return false;
    }
    if (record.outcome === "failed" && record.reason === "none") {
      return false;
    }
    if (
      record.outcome === "rejected" &&
      !["overloaded", "rate_limited", "circuit_open", "feature_disabled"].includes(record.reason)
    ) {
      return false;
    }
    if (
      record.outcome === "cancelled" &&
      !["client_closed", "write_failed", "internal_error", "server_shutdown"].includes(
        record.reason,
      )
    ) {
      return false;
    }
    return (
      ["success", "failed", "rejected", "cancelled"].includes(record.outcome) && record.amount === 0
    );
  });
export type PhaseRecord = Readonly<z.infer<typeof phaseRecordSchema>>;
export const timedPhases: readonly PhaseRecord["phase"][] = Object.freeze([
  "preparation_admission",
  "preparation",
  "execution_admission",
  "source_queue",
  "source_intent_ack",
  "source_acquired_ack",
  "source_settle_ack",
  "loader",
  "initial_enqueue",
  "initial_write",
  "writer_write",
  "cleanup",
  "cancellation_cleanup",
  "late_cleanup",
]);
