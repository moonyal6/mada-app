import "server-only";
import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type {
  CardRemovalResult,
  ChargeRequest,
  ChargeResult,
  HostedPaymentRequest,
  HostedPaymentResult,
  HostedPaymentStarted,
  MaskedCard,
  PaymentProvider,
  RefundResult,
  WebhookEvent,
} from "./types";

export type FakeChargeOutcome = "succeed" | "decline" | "timeout";
export type FakeRemovalOutcome = "succeed" | "fail";
export type WebhookDelivery = { body: string; headers: Record<string, string> };
export type FakeProvider = PaymentProvider & {
  /** Outcomes for the next charges that use a new idempotency key, in order. Empty queue = succeed. */
  queueChargeOutcomes(...outcomes: FakeChargeOutcome[]): void;
  /** Outcomes for the next card removals, in order. Empty queue = succeed. Separate from the charge queue. */
  queueCardRemovalOutcomes(...outcomes: FakeRemovalOutcome[]): void;
  /** The payer on the hosted page. Throws for an unknown or already-completed payment. */
  completeHostedPayment(paymentId: string, outcome: "succeed" | "decline", card?: MaskedCard): void;
  /** Removes and returns the deliveries queued so far. */
  takeWebhooks(opts?: { duplicate?: boolean; order?: "as_occurred" | "reversed" }): WebhookDelivery[];
};

type PaymentRecord = {
  hosted: boolean;
  status: "pending" | "paid" | "declined";
  total: number;
  returned: number;
  code?: string;
  token?: string;
  card?: MaskedCard;
};

type ChargeRecord = { token: string; amount: number; result: ChargeResult; takenPaymentId?: string };

const SIGNATURE_HEADER = "x-fake-signature";
const HEX_64 = /^[0-9a-f]{64}$/;

function checkAmount(amount: unknown): asserts amount is number {
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error("amount must be a whole number of halalas greater than 0");
  }
}

function checkCard(card: MaskedCard): MaskedCard {
  const { brand, last4, expMonth, expYear } = card;
  if (typeof brand !== "string" || brand === "") throw new Error("card brand is required");
  if (typeof last4 !== "string" || !/^[0-9]{4}$/.test(last4)) throw new Error("card last4 must be four digits");
  if (!Number.isInteger(expMonth) || expMonth < 1 || expMonth > 12) throw new Error("card expMonth must be 1 to 12");
  if (!Number.isInteger(expYear) || expYear < 1000 || expYear > 9999) throw new Error("card expYear must be four digits");
  return { brand, last4, expMonth, expYear };
}

function isEvent(value: unknown): value is WebhookEvent {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v).sort().join(",");
  return (
    keys === "amountHalalas,id,occurredAt,paymentId,type" &&
    typeof v.id === "string" &&
    (v.type === "payment.paid" || v.type === "payment.failed" || v.type === "payment.refunded") &&
    typeof v.paymentId === "string" &&
    typeof v.amountHalalas === "number" &&
    typeof v.occurredAt === "string"
  );
}

export function createFakeProvider(opts?: { now?: () => Date }): FakeProvider {
  const now = opts?.now ?? (() => new Date());
  const tag = Array.from({ length: 8 }, () => String.fromCharCode(97 + randomInt(26))).join("");
  const secret = randomBytes(32);
  const seq = { pay: 0, tok: 0, evt: 0 };
  const payments = new Map<string, PaymentRecord>();
  const tokens = new Set<string>();
  const charges = new Map<string, ChargeRecord>();
  const outcomes: FakeChargeOutcome[] = [];
  const removals: FakeRemovalOutcome[] = [];
  const deliveries: WebhookDelivery[] = [];
  let lastMs = Number.NEGATIVE_INFINITY;

  const newId = (kind: "pay" | "tok" | "evt") => `${kind}_fake_${tag}_${++seq[kind]}`;
  const sign = (body: string) => createHmac("sha256", secret).update(body).digest("hex");

  function queueEvent(type: WebhookEvent["type"], paymentId: string, amountHalalas: number) {
    lastMs = Math.max(now().getTime(), lastMs + 1);
    const event: WebhookEvent = { id: newId("evt"), type, paymentId, amountHalalas, occurredAt: new Date(lastMs).toISOString() };
    const body = JSON.stringify(event);
    deliveries.push({ body, headers: { "content-type": "application/json", [SIGNATURE_HEADER]: sign(body) } });
  }

  function newPayment(record: PaymentRecord): string {
    const id = newId("pay");
    payments.set(id, record);
    return id;
  }

  return {
    async startHostedPayment(req: HostedPaymentRequest): Promise<HostedPaymentStarted> {
      checkAmount(req.amountHalalas);
      let url: URL;
      try {
        url = new URL(req.callbackUrl);
      } catch {
        throw new Error("callbackUrl must be an absolute URL");
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("callbackUrl must be an absolute web URL");
      const paymentId = newPayment({ hosted: true, status: "pending", total: req.amountHalalas, returned: 0 });
      url.searchParams.set("id", paymentId);
      return { paymentId, redirectUrl: url.toString() };
    },

    async readHostedPayment(paymentId: string): Promise<HostedPaymentResult> {
      const p = payments.get(paymentId);
      if (!p || !p.hosted) return { status: "not_found" };
      if (p.status === "pending") return { status: "pending", paymentId };
      if (p.status === "declined") return { status: "declined", paymentId, code: p.code ?? "card_declined" };
      if (!p.token || !p.card) return { status: "not_found" }; // a charge, not a hosted payment
      return { status: "paid", paymentId, amountHalalas: p.total, token: p.token, card: { ...p.card } };
    },

    async charge(req: ChargeRequest): Promise<ChargeResult> {
      checkAmount(req.amountHalalas);
      if (typeof req.token !== "string" || req.token === "") throw new Error("token is required");
      if (typeof req.idempotencyKey !== "string" || req.idempotencyKey === "") throw new Error("idempotencyKey is required");

      const prior = charges.get(req.idempotencyKey);
      if (prior) {
        if (prior.token !== req.token || prior.amount !== req.amountHalalas) throw new Error("idempotency key reused with a different request");
        if (prior.result.status === "unknown" && prior.takenPaymentId) {
          return { status: "paid", paymentId: prior.takenPaymentId, amountHalalas: prior.amount };
        }
        return prior.result;
      }

      if (!tokens.has(req.token)) {
        const paymentId = newPayment({ hosted: false, status: "declined", total: req.amountHalalas, returned: 0, code: "unknown_token" });
        queueEvent("payment.failed", paymentId, req.amountHalalas);
        const result: ChargeResult = { status: "declined", paymentId, code: "unknown_token" };
        charges.set(req.idempotencyKey, { token: req.token, amount: req.amountHalalas, result });
        return result;
      }

      const outcome = outcomes.shift() ?? "succeed";
      if (outcome === "decline") {
        const paymentId = newPayment({ hosted: false, status: "declined", total: req.amountHalalas, returned: 0, code: "card_declined" });
        queueEvent("payment.failed", paymentId, req.amountHalalas);
        const result: ChargeResult = { status: "declined", paymentId, code: "card_declined" };
        charges.set(req.idempotencyKey, { token: req.token, amount: req.amountHalalas, result });
        return result;
      }
      const paymentId = newPayment({ hosted: false, status: "paid", total: req.amountHalalas, returned: 0 });
      queueEvent("payment.paid", paymentId, req.amountHalalas);
      if (outcome === "timeout") {
        const result: ChargeResult = { status: "unknown" };
        charges.set(req.idempotencyKey, { token: req.token, amount: req.amountHalalas, result, takenPaymentId: paymentId });
        return result;
      }
      const result: ChargeResult = { status: "paid", paymentId, amountHalalas: req.amountHalalas };
      charges.set(req.idempotencyKey, { token: req.token, amount: req.amountHalalas, result });
      return result;
    },

    async refund(paymentId: string, amountHalalas: number): Promise<RefundResult> {
      checkAmount(amountHalalas);
      const p = payments.get(paymentId);
      if (!p) return { status: "refused", reason: "not_found" };
      if (p.status !== "paid") return { status: "refused", reason: "not_paid" };
      if (p.returned + amountHalalas > p.total) return { status: "refused", reason: "exceeds_paid" };
      p.returned += amountHalalas;
      queueEvent("payment.refunded", paymentId, amountHalalas);
      return { status: "refunded", paymentId, amountHalalas };
    },

    async deleteSavedCard(token: string): Promise<CardRemovalResult> {
      if (typeof token !== "string" || token === "") throw new Error("token is required");
      const o = removals.shift() ?? "succeed";
      if (o === "fail") throw new Error("card removal failed");
      return tokens.delete(token) ? { status: "deleted" } : { status: "not_found" };
    },

    async verifyWebhook(rawBody: string, headers: Headers): Promise<WebhookEvent | null> {
      try {
        const given = headers.get(SIGNATURE_HEADER);
        if (given === null || !HEX_64.test(given)) return null;
        const expected = sign(rawBody);
        const a = Buffer.from(given, "hex");
        const b = Buffer.from(expected, "hex");
        if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
        const parsed: unknown = JSON.parse(rawBody);
        if (!isEvent(parsed)) return null;
        const { id, type, paymentId, amountHalalas, occurredAt } = parsed;
        return { id, type, paymentId, amountHalalas, occurredAt };
      } catch {
        return null;
      }
    },

    queueChargeOutcomes(...next: FakeChargeOutcome[]): void {
      outcomes.push(...next);
    },

    queueCardRemovalOutcomes(...next: FakeRemovalOutcome[]): void {
      removals.push(...next);
    },

    completeHostedPayment(paymentId: string, outcome: "succeed" | "decline", card?: MaskedCard): void {
      const p = payments.get(paymentId);
      if (!p || p.status !== "pending" || p.token !== undefined) throw new Error("no pending hosted payment with that id");
      if (outcome === "decline") {
        p.status = "declined";
        p.code = "card_declined";
        queueEvent("payment.failed", paymentId, p.total);
        return;
      }
      const kept = card
        ? checkCard(card)
        : { brand: "visa", last4: "1111", expMonth: 12, expYear: now().getUTCFullYear() + 3 };
      const token = newId("tok");
      tokens.add(token);
      p.status = "paid";
      p.token = token;
      p.card = kept;
      queueEvent("payment.paid", paymentId, p.total);
    },

    takeWebhooks(opts?: { duplicate?: boolean; order?: "as_occurred" | "reversed" }): WebhookDelivery[] {
      const taken = deliveries.splice(0, deliveries.length);
      if (opts?.order === "reversed") taken.reverse();
      if (!opts?.duplicate) return taken;
      return taken.flatMap((d) => [d, { body: d.body, headers: { ...d.headers } }]);
    },
  };
}
