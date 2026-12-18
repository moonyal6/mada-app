import * as Sentry from "@sentry/nextjs";

export async function register() {
  // Node only: every route here runs on the Node runtime; Edge is not set up.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // First, so a refused payment setup stops the server. Next only logs an error
    // thrown from here and keeps serving (500s), so the refusal exits explicitly.
    const { checkPaymentsConfig } = await import("./lib/server/payments");
    try {
      checkPaymentsConfig();
    } catch (error) {
      console.error(error instanceof Error ? error.message : "payment provider refused");
      process.exit(1);
    }
    await import("./sentry.server.config");
  }
}

export const onRequestError = Sentry.captureRequestError;
