import { clientIp } from "@/lib/server/clientIp";
import { requestSignUpCode } from "@/lib/server/signUp";

export const runtime = "nodejs";

const STATUS = { invalid_email: 400, sender_unavailable: 503, too_many_requests: 429 } as const;

/**
 * Asks for a sign-up code (#271). The same answer for every well-formed
 * email, whether or not an account has it. POST only: anything else is 405.
 */
export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }
  const { email } = body as Record<string, unknown>;
  const { status } = await requestSignUpCode({
    email: typeof email === "string" ? email : "",
    ip: clientIp(request),
  });
  if (status === "accepted") return Response.json({ ok: true });
  return Response.json({ error: status }, { status: STATUS[status] });
}
