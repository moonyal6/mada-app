import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE, endAuthSession, sessionCookieOptions } from "@/lib/server/authSession";

export const runtime = "nodejs";

/**
 * Signs out (#46): revokes the session of the request's mada_session cookie,
 * if any, and clears the cookie. Always 200, signed in or not, so a double
 * click or a stale tab never shows an error. POST only: anything else is
 * 405; a GET would be reachable by link prefetch.
 */
export async function POST(request: NextRequest) {
  await endAuthSession(request.cookies.get(SESSION_COOKIE)?.value);
  const res = NextResponse.json({ ok: true });
  res.cookies.set(SESSION_COOKIE, "", { ...sessionCookieOptions(request), maxAge: 0, sameSite: "strict" });
  return res;
}
