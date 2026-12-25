import "server-only";
import { createHash } from "node:crypto";
import { normalizeClinicName } from "@/lib/clinicInput";
import { normalizeCode } from "@/lib/signInInput";
import { normalizeOwnerName, normalizeSignUpEmail } from "@/lib/signUpInput";
import { TERMS_VERSION } from "@/lib/terms";
import { signupCodeIssue, signupComplete } from "./db";
import { newCode } from "./loginCodes";
import { loginCodeSender, type LoginCodeSender } from "./loginCodeSender";

/*
 * Clinic sign-up (#271): a code to an email, then the clinic and its owner.
 * As with login codes, the database gets the code's hash only, and no log
 * line or error message written here holds a code, a hash or an email.
 */

/** Its own prefix: a login code never works here, and the reverse. */
function codeHash(email: string, code: string): string {
  return createHash("sha256").update(`mada-signup-code/v1\n${email}\n${code}`, "utf8").digest("hex");
}

/**
 * Asks for a code. Accounts are never looked up, so the answer and the work
 * are the same whether or not the email has one. The sender is checked
 * before a code is generated: where it may not run, sign-up is closed and
 * the database is not touched.
 */
export async function requestSignUpCode(input: {
  email: string;
  ip: string;
}): Promise<{ status: "accepted" | "invalid_email" | "too_many_requests" | "sender_unavailable" }> {
  const email = normalizeSignUpEmail(input.email);
  if (!email) return { status: "invalid_email" };

  let sender: LoginCodeSender;
  try {
    sender = loginCodeSender();
  } catch (e) {
    console.error("[auth] " + (e instanceof Error ? e.message : String(e)));
    return { status: "sender_unavailable" };
  }

  const code = newCode();
  if ((await signupCodeIssue(email, input.ip, codeHash(email, code))) === "limited") {
    return { status: "too_many_requests" };
  }
  try {
    await sender.send({ channel: "email", to: email, code });
  } catch {
    // The error may hold the message it failed to send: it is not logged.
    console.error(`[auth] sign-up code send failed (${sender.name})`);
  }
  return { status: "accepted" };
}

/**
 * Checks the code and creates the clinic. Everything that can be refused
 * without the database is refused first, so it neither burns the code nor
 * counts as a failure. `invalid_code` covers an email that already has an
 * account.
 */
export async function completeSignUp(input: {
  email: unknown;
  code: unknown;
  clinicName: unknown;
  ownerName: unknown;
  termsVersion: unknown;
  ip: string;
}): Promise<
  | { status: "ok"; staffId: string }
  | {
      status:
        | "invalid_email"
        | "invalid_code_format"
        | "invalid_clinic_name"
        | "invalid_owner_name"
        | "terms_outdated"
        | "invalid_code"
        | "too_many_attempts";
    }
> {
  const email = normalizeSignUpEmail(input.email);
  if (!email) return { status: "invalid_email" };
  const code = normalizeCode(input.code);
  if (!code) return { status: "invalid_code_format" };
  const clinicName = normalizeClinicName(input.clinicName);
  if (!clinicName) return { status: "invalid_clinic_name" };
  const ownerName = normalizeOwnerName(input.ownerName);
  if (!ownerName) return { status: "invalid_owner_name" };
  if (input.termsVersion !== TERMS_VERSION) return { status: "terms_outdated" };

  const result = await signupComplete({
    email,
    ip: input.ip,
    codeHash: codeHash(email, code),
    clinicName,
    ownerName,
    termsVersion: TERMS_VERSION,
  });
  if (result.outcome === "created") return { status: "ok", staffId: result.staffId };
  return { status: result.outcome === "blocked" ? "too_many_attempts" : "invalid_code" };
}
