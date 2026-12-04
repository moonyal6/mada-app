import { clinicToday, createInvoice, getPatient, listInvoices } from "@/lib/server/db";
import { currentClinicId, signedOut } from "@/lib/server/clinic";
import { parseAmount } from "@/lib/amount";

export const runtime = "nodejs";

export async function GET() {
  const clinicId = await currentClinicId();
  if (!clinicId) return signedOut();
  return Response.json({ invoices: await listInvoices(clinicId) });
}

export async function POST(request: Request) {
  const clinicId = await currentClinicId();
  if (!clinicId) return signedOut();
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }
  const patientId = body.patientId;
  const desc =
    typeof body.desc === "string" && body.desc.trim()
      ? body.desc.trim()
      : "جلسة";
  const paid = body.paid === true;
  if (typeof patientId !== "string" || !patientId) {
    return Response.json({ error: "invalid_body" }, { status: 400 });
  }
  const amount = parseAmount(body.amount);
  if (amount === null) {
    return Response.json({ error: "invalid_amount" }, { status: 400 });
  }
  if (!(await getPatient(clinicId, patientId))) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  const invoice = await createInvoice(clinicId, {
    patientId,
    date: clinicToday(),
    items: [{ desc, amount }],
    total: amount,
    paid,
  });
  return Response.json({ invoice }, { status: 201 });
}
