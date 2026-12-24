export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { pqe } = await import("./lib/pqe.js");
    process.once("SIGTERM", async () => {
      await pqe.close();
      process.stdout.write("[test] pqe closed\n");
    });
  }
}
