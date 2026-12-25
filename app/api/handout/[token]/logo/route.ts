import { withHandout } from "@/lib/server/db";
import { stripLogoMetadata } from "@/lib/clinicLogo";

export const runtime = "nodejs";

/**
 * The clinic's logo for the holder of a handout token (#269): the clinic of the
 * token's session, served without the file's metadata. No caching, so a
 * replaced or removed logo doesn't linger.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const stored = await withHandout(token, (h) => h.logo());
  // Stripped after the transaction has closed.
  const image = stored && stripLogoMetadata(stored.image);
  if (!stored || !image) {
    return Response.json({ error: "not_found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  return new Response(image, {
    headers: {
      "Content-Type": stored.contentType,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'",
    },
  });
}
