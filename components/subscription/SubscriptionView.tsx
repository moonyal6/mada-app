import type { ReactNode } from "react";
import { toAr } from "@/lib/arabic";
import {
  CHECKOUT_OUTCOME,
  CONTACT,
  INVOICE_STATUS_LABEL,
  NO_CARD,
  NO_INVOICES,
  NO_PLAN,
  NO_SEAT_PRICE,
  REPORTS_LABEL,
  REPORTS_TITLE,
  STATUS_LABEL,
  cardText,
  halalasText,
  invoicePath,
  nextChargeText,
  reportsUsedText,
  riyadhDateText,
  scheduledText,
  seatsOverText,
  statusMeaning,
  type BillingView,
  type CheckoutOutcome,
  type ScheduledChange,
} from "@/lib/subscription";

const ROW = { display: "flex", flexWrap: "wrap", gap: "4px 16px", justifyContent: "space-between", padding: "6px 0" } as const;

function Row({ label, k, children }: { label: string; k: string; children: ReactNode }) {
  return (
    <div style={ROW}>
      <span>{label}</span>
      <strong data-billing={k}>{children}</strong>
    </div>
  );
}

/** The owner's subscription: plan, seats, status, next charge, card and invoices (#137). A server component. */
export function SubscriptionView({
  view,
  outcome = null,
  form = null,
  payer = null,
  showContact = true,
  scheduled = null,
}: {
  view: BillingView;
  outcome?: CheckoutOutcome | null;
  form?: ReactNode;
  payer?: ReactNode;
  showContact?: boolean;
  scheduled?: ScheduledChange | null;
}) {
  const d = riyadhDateText;
  return (
    <>
      {outcome === null ? null : (
        <div className="card">
          <p data-billing="checkout-outcome" style={{ margin: 0, lineHeight: 1.7 }}>
            {CHECKOUT_OUTCOME[outcome]}
          </p>
        </div>
      )}
      <div className="card">
        <h3>الاشتراك</h3>
        <Row label="الخطة" k="plan">
          {view.planName ?? NO_PLAN}
        </Row>
        <Row label="سعر المقعد" k="seat-price">
          {view.unitPriceHalalas === null ? NO_SEAT_PRICE : halalasText(view.unitPriceHalalas)}
        </Row>
        <Row label="الحالة" k="status">
          {STATUS_LABEL[view.status]}
        </Row>
        <p data-billing="meaning" style={{ margin: "8px 0 0", lineHeight: 1.7 }}>
          {statusMeaning(view.status, view.periodEnd)}
        </p>
      </div>
      <div className="card">
        <h3>المقاعد</h3>
        <Row label="مقاعد الاشتراك" k="seats-paid">
          {toAr(view.seats)}
        </Row>
        <Row label="المقاعد المستخدمة" k="seats-used">
          {toAr(view.seatsUsed)}
        </Row>
      </div>
      {view.reports ? (
        <div className="card">
          <h3>{REPORTS_TITLE}</h3>
          <Row label={REPORTS_LABEL} k="reports">
            {reportsUsedText(view.reports.used, view.reports.allowed)}
          </Row>
        </div>
      ) : null}
      <div className="card">
        <h3>الدفعة القادمة</h3>
        <p data-billing="next-charge" style={{ margin: 0 }}>
          {nextChargeText(
            scheduled !== null && view.status === "active" && view.periodEnd !== null
              ? { ...view, seats: scheduled.seats, unitPriceHalalas: scheduled.unitPriceHalalas }
              : view,
          )}
        </p>
        {scheduled !== null && view.status === "active" && view.periodEnd !== null ? (
          <p data-billing="scheduled" style={{ margin: "8px 0 0", lineHeight: 1.7 }}>
            {scheduledText(scheduled, view.periodEnd)}
          </p>
        ) : null}
        {scheduled !== null && view.status === "active" && scheduled.seats < view.seatsUsed ? (
          <p data-billing="scheduled-over" style={{ margin: "8px 0 0", lineHeight: 1.7 }}>
            {seatsOverText(view.seatsUsed, scheduled.seats)}
          </p>
        ) : null}
      </div>
      <div className="card">
        <h3>البطاقة المحفوظة</h3>
        <p data-billing="card" style={{ margin: 0 }}>
          {view.card === null ? NO_CARD : cardText(view.card)}
        </p>
        {showContact ? (
          <p data-billing="contact" style={{ margin: "8px 0 0" }}>
            {CONTACT}
          </p>
        ) : null}
      </div>
      {form}
      {payer}
      <div className="card">
        <h3>الفواتير</h3>
        {view.invoices.length === 0 ? (
          <p data-billing="no-invoices" style={{ margin: 0 }}>
            {NO_INVOICES}
          </p>
        ) : (
          view.invoices.map((inv) => (
            <div key={inv.number} data-billing-invoice={inv.number} style={{ ...ROW, borderTop: "1px solid var(--line)" }}>
              <span data-field="number">{`فاتورة رقم ${toAr(inv.number)}`}</span>
              <span data-field="issued">{d(inv.issuedAt)}</span>
              <span data-field="period">{`من ${d(inv.periodStart)} إلى ${d(inv.periodEnd)}`}</span>
              <span data-field="total">{halalasText(inv.totalHalalas)}</span>
              <span data-field="status">{INVOICE_STATUS_LABEL[inv.status]}</span>
              <a data-download href={invoicePath(inv.number)} download>
                تنزيل الفاتورة
              </a>
            </div>
          ))
        )}
      </div>
    </>
  );
}
