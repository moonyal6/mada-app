import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE, sessionCookieOptions, startAuthSession } from "@/lib/server/authSession";
import { clientIp } from "@/lib/server/clientIp";
import { completeSignUp } from "@/lib/server/signUp";

export const runtime = "nodejs";

const STATUS = {
  invalid_email: 400,
  invalid_code_format: 400,
  invalid_clinic_name: 400,
  invalid_owner_name: 400,
  terms_outdated: 409,
  invalid_code: 401,
  too_many_attempts: 429,
} as const;

/**
 * Creates a clinic and its owner from a sign-up code (#271). The 200 sets the
 * mada_session cookie and revokes the session of the cookie the request
 * carried, as the login-code check does. The body carries nothing about the
 * account. POST only: anything else is 405.
 */
export async function POST(request: NextRequest) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }
  const { email, code, clinicName, ownerName, termsVersion } = body as Record<string, unknown>;
  const result = await completeSignUp({ email, code, clinicName, ownerName, termsVersion, ip: clientIp(request) });
  if (result.status === "ok") {
    const token = await startAuthSession(result.staffId, request.cookies.get(SESSION_COOKIE)?.value);
    const res = NextResponse.json({ ok: true });
    res.cookies.set(SESSION_COOKIE, token, sessionCookieOptions(request));
    return res;
  }
  return Response.json({ error: result.status }, { status: STATUS[result.status] });
}
