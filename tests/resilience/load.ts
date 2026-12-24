// The clients of the load scenarios, in a process of their own as in production. In one process
// with the application they shared its event loop, and a slow machine could not keep the rate.
import { loadRequestSchema, openLoop, type LoadReply } from "./harness.ts";

const reply = (value: LoadReply) => process.send?.(value);

process.on("disconnect", () => process.exit());
process.on("message", (message) => {
  void openLoop(loadRequestSchema.parse(message)).then(
    (cohort) => reply({ cohort }),
    (error: unknown) => {
      const causes: unknown[] = error instanceof AggregateError ? error.errors : [error];
      reply({ error: causes.slice(0, 3).map(String).join("; ") });
    },
  );
});
