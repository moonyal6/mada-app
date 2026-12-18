import { currentSignIn } from "@/lib/server/authSession";
import { forbidden, signedOut } from "@/lib/server/clinic";
import { ownerInvoice } from "@/lib/server/db";
import { invoiceHtml, parseInvoiceNumber } from "@/lib/subscription";

export const runtime = "nodejs";

const notFound = () =>
  Response.json({ error: "not_found" }, { status: 404, headers: { "Cache-Control": "no-store" } });

/**
 * One subscription invoice as a downloadable Arabic HTML file, for the
 * clinic's owner (#137). Checked in order: 401 signed out, 403 for anyone who
 * is not an owner (before the number is read, so a therapist can't tell which
 * numbers exist), 404 for a number that isn't canonical or isn't this
 * clinic's (one answer for both), then 200. It only reads, so it works in
 * every subscription status.
 */
export async function GET(_request: Request, ctx: { params: Promise<{ number: string }> }) {
  const signIn = await currentSignIn();
  if (!signIn) return signedOut();
  if (signIn.role !== "owner") return forbidden();
  const n = parseInvoiceNumber((await ctx.params).number);
  if (n === null) return notFound();
  const doc = await ownerInvoice(signIn.clinicId, n);
  if (doc === null) return notFound();
  return new Response(invoiceHtml(doc), {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Disposition": `attachment; filename="mada-invoice-${n}.html"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
    },
  });
}
