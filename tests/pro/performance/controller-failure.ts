import { workerControllerStartupDiagnosticSchema } from "../worker-startup-evidence.ts";
import { z } from "zod";

const ageMs = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER);
const waitName = z
  .string()
  .regex(/^[a-zA-Z0-9_]{1,128}$/u)
  .nullable();
export const providerApplicationPattern =
  "^pqe[.]provider[.][a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$";
const sharedOperations = new Set(["transaction_begin", "commit", "rollback", "other"]);
export const controlActivitySchema = z
  .array(
    z
      .strictObject({
        pid: z.number().int().positive().max(2147483647),
        application: z.union([
          z.literal("pqe.pro.control"),
          z.string().regex(new RegExp(providerApplicationPattern, "u")),
        ]),
        role: z.enum([
          "pqe_control_writer_1",
          "pqe_control_writer_2",
          "pqe_control_writer_3",
          "pqe_provider_writer_1",
          "pqe_provider_writer_2",
          "pqe_provider_writer_3",
        ]),
        state: z
          .enum(["active", "idle", "idle in transaction", "idle in transaction (aborted)"])
          .nullable(),
        waitType: waitName,
        waitEvent: waitName,
        queryAgeMs: ageMs.nullable(),
        transactionAgeMs: ageMs.nullable(),
        blockers: z.array(z.number().int().nonnegative().max(2147483647)).max(12),
        operation: z.enum([
          "begin",
          "begin_registered",
          "write_pair",
          "acquired",
          "settle",
          "transaction_begin",
          "commit",
          "rollback",
          "lookup_generation",
          "lookup_outcome",
          "lookup",
          "command_lock",
          "authority_lock",
          "renew",
          "provider_begin",
          "provider_finish",
          "provider_fence",
          "other",
        ]),
      })
      .superRefine((row, context) => {
        const control = row.application === "pqe.pro.control";
        const providerOperation = row.operation.startsWith("provider_");

        if (control !== row.role.startsWith("pqe_control_writer_")) {
          context.addIssue({ code: "custom", message: "Application and role ownership mismatch" });
        }

        if (
          (control && providerOperation) ||
          (!control && !providerOperation && !sharedOperations.has(row.operation))
        ) {
          context.addIssue({
            code: "custom",
            message: "Application and operation ownership mismatch",
          });
        }
      }),
  )
  .max(12);

async function capture<T>(read: () => Promise<unknown>, schema: { parse(raw: unknown): T }) {
  let raw: unknown;

  try {
    raw = await read();
  } catch {
    return { status: "capture_failed" as const, value: null };
  }

  try {
    return { status: "captured" as const, value: schema.parse(raw) };
  } catch {
    return { status: "validation_failed" as const, value: null };
  }
}

export function captureControlActivity(read: () => Promise<unknown>) {
  return capture(read, controlActivitySchema);
}

/** The cached read stays query-free; optional activity reuses the existing operational observer. */
export async function captureControllerFailure(
  stage: "first_attempt" | "sampler_failure" | "after_original_attempts",
  read: () => Promise<unknown>,
  readActivity?: () => Promise<unknown>,
) {
  const [control, activity] = await Promise.all([
    capture(read, workerControllerStartupDiagnosticSchema),
    readActivity
      ? captureControlActivity(readActivity)
      : Promise.resolve({ status: "not_requested" as const, value: null }),
  ]);

  return {
    type: "control_failure_diagnostics",
    stage,
    status: control.status,
    control: control.value,
    activityStatus: activity.status,
    activity: activity.value,
  };
}
