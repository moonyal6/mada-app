import { settleCheckoutPayment } from "@/lib/server/checkout";
import { paymentsEnabled } from "@/lib/server/payments";

export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

const see = (path: string) => new Response(null, { status: 303, headers: { Location: path, ...NO_STORE } });

/**
 * Where the hosted payment page sends the payer back (#138, D19). No session:
 * the payer may come back in another browser, and the answer comes from the
 * provider, not from this request. `?id=` is the payment id. 404 with no
 * provider; otherwise it settles the payment and answers 303 to
 * `/subscription?checkout=<paid|declined|pending|not_applied|unknown>`, a
 * pending one adding `&payment=<id>`.
 */
export async function GET(request: Request) {
  if (!paymentsEnabled()) return Response.json({ error: "not_found" }, { status: 404, headers: NO_STORE });
  const id = new URL(request.url).searchParams.get("id");
  if (id === null || id === "" || id.length > 200) return see("/subscription?checkout=unknown");
  const outcome = await settleCheckoutPayment(id);
  return see(
    outcome === "pending"
      ? `/subscription?checkout=pending&payment=${encodeURIComponent(id)}`
      : `/subscription?checkout=${outcome}`,
  );
}
