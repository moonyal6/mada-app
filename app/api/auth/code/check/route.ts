import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE, sessionCookieOptions, startAuthSession } from "@/lib/server/authSession";
import { clientIp } from "@/lib/server/clientIp";
import { checkLoginCode } from "@/lib/server/loginCodes";

export const runtime = "nodejs";

const STATUS = {
  invalid_identifier: 400,
  invalid_code_format: 400,
  invalid_code: 401,
  too_many_attempts: 429,
} as const;

/**
 * Checks a login code (#45). A correct code is used up and starts a session
 * (#46): the 200 sets the mada_session cookie, and revokes the session of
 * the cookie the request carried, if any. The body still carries nothing
 * about the account, and no other answer sets a cookie.
 * POST only: anything else is 405.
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
  const { identifier, code } = body as Record<string, unknown>;
  const result = await checkLoginCode({
    identifier: typeof identifier === "string" ? identifier : "",
    code: typeof code === "string" ? code : "",
    ip: clientIp(request),
  });
  if (result.status === "ok") {
    const token = await startAuthSession(result.staffId, request.cookies.get(SESSION_COOKIE)?.value);
    const res = NextResponse.json({ ok: true });
    res.cookies.set(SESSION_COOKIE, token, sessionCookieOptions(request));
    return res;
  }
  const fail = NextResponse.json({ error: result.status }, { status: STATUS[result.status] });
  fail.cookies.set(SESSION_COOKIE, "x", sessionCookieOptions(request));
  return fail;
}
