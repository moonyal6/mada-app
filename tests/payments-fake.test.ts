import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

// T1 to T11 of #135 (payment provider interface and a fake provider), written
// before the implementation, in a separate session, from the approved spec
// (v2). PR 135-0 ships them with no lib/server/payments/, so every test here
// is red on main by design, until 135a merges. No database and no server.
//
// What each does on main, where lib/server/payments/fake.ts doesn't exist: the
// dynamic import in load() rejects, so the first line of every test fails.
// T11's source scan fails the same way: the directory is missing.
//
// The module is imported by a computed path, so `tsc` doesn't resolve it and
// typecheck stays green on main. `server-only` is mocked (D14): the real one
// throws outside a bundler's server build.
//
// Ids hold no digits but their counter, so the digit-run check of T11 never
// reads the signature header (random hex) and never flags an id.

vi.mock("server-only", () => ({}));

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FAKE = path.join(ROOT, "lib", "server", "payments", "fake.ts");
const PAYMENTS_DIR = path.join(ROOT, "lib", "server", "payments");

type MaskedCard = { brand: string; last4: string; expMonth: number; expYear: number };
type Hosted = { paymentId: string; redirectUrl: string };
type HostedResult =
  | { status: "paid"; paymentId: string; amountHalalas: number; token: string; card: MaskedCard }
  | { status: "declined"; paymentId: string; code: string }
  | { status: "pending"; paymentId: string }
  | { status: "not_found" };
type ChargeResult =
  | { status: "paid"; paymentId: string; amountHalalas: number }
  | { status: "declined"; paymentId: string; code: string }
  | { status: "unknown" };
type RefundResult =
  | { status: "refunded"; paymentId: string; amountHalalas: number }
  | { status: "refused"; reason: "not_found" | "not_paid" | "exceeds_paid" };
type WebhookEvent = {
  id: string;
  type: "payment.paid" | "payment.failed" | "payment.refunded";
  paymentId: string;
  amountHalalas: number;
  occurredAt: string;
};
type Delivery = { body: string; headers: Record<string, string> };
type Outcome = "succeed" | "decline" | "timeout";
type Fake = {
  startHostedPayment(req: { amountHalalas: number; description: string; callbackUrl: string }): Promise<Hosted>;
  readHostedPayment(paymentId: string): Promise<HostedResult>;
  charge(req: { token: string; amountHalalas: number; description: string; idempotencyKey: string }): Promise<ChargeResult>;
  refund(paymentId: string, amountHalalas: number): Promise<RefundResult>;
  verifyWebhook(rawBody: string, headers: Headers): Promise<WebhookEvent | null>;
  queueChargeOutcomes(...outcomes: Outcome[]): void;
  completeHostedPayment(paymentId: string, outcome: "succeed" | "decline", card?: MaskedCard): void;
  takeWebhooks(opts?: { duplicate?: boolean; order?: "as_occurred" | "reversed" }): Delivery[];
};
type FakeModule = { createFakeProvider: (opts?: { now?: () => Date }) => Fake };

async function load(): Promise<FakeModule> {
  return (await import(/* @vite-ignore */ FAKE)) as FakeModule;
}

const T0 = Date.parse("2031-03-01T12:00:00Z");
const CALLBACK = "https://clinic.example.test/pay/return";

/** A fake whose clock stands still at T0. */
async function make(): Promise<Fake> {
  return (await load()).createFakeProvider({ now: () => new Date(T0) });
}

/** Rejects (or throws) when `fn` does; a sync throw counts as a rejection. */
const expectRejects = (fn: () => unknown) => expect((async () => fn())()).rejects.toThrow();

const events = (deliveries: Delivery[]): WebhookEvent[] => deliveries.map((d) => JSON.parse(d.body) as WebhookEvent);

const PAY_ID = /^pay_fake_[a-z]{8}_[0-9]+$/;
const TOK_ID = /^tok_fake_[a-z]{8}_[0-9]+$/;
const EVT_ID = /^evt_fake_[a-z]{8}_[0-9]+$/;

/** A hosted payment that the payer paid: its id, its token. The webhook it queued is still queued. */
async function hostedPaid(p: Fake, amountHalalas = 5000): Promise<{ paymentId: string; token: string }> {
  const started = await p.startHostedPayment({ amountHalalas, description: "hosted", callbackUrl: CALLBACK });
  p.completeHostedPayment(started.paymentId, "succeed");
  const read = await p.readHostedPayment(started.paymentId);
  if (read.status !== "paid") throw new Error(`hostedPaid: the payment reads ${read.status}`);
  return { paymentId: started.paymentId, token: read.token };
}

/** A minted token, with the webhooks of getting it already taken. */
async function mintToken(p: Fake): Promise<string> {
  const { token } = await hostedPaid(p);
  p.takeWebhooks();
  return token;
}

let keyCounter = 0;
/** A charge request with a key never used before. */
const req = (token: string, amountHalalas: number, idempotencyKey = `key-${++keyCounter}`) => ({
  token,
  amountHalalas,
  description: "session",
  idempotencyKey,
});

/** Three events in a known order: a hosted payment paid, a charge paid, a refund. */
async function scenario(p: Fake): Promise<void> {
  const { token } = await hostedPaid(p, 2000);
  const charged = await p.charge(req(token, 1000));
  if (charged.status !== "paid") throw new Error(`scenario: the charge is ${charged.status}`);
  await p.refund(charged.paymentId, 300);
}

describe("the fake payment provider (#135)", () => {
  it("T1: a hosted payment is pending until the payer completes it, then reads paid with a token and a masked card; bad input throws and queues nothing", async () => {
    const p = await make();
    const started = await p.startHostedPayment({ amountHalalas: 12_500, description: "اشتراك", callbackUrl: CALLBACK });
    expect(started.paymentId).toMatch(PAY_ID);
    const redirect = new URL(started.redirectUrl);
    expect(redirect.origin).toBe(new URL(CALLBACK).origin);
    expect(redirect.pathname).toBe(new URL(CALLBACK).pathname);
    expect(redirect.searchParams.get("id")).toBe(started.paymentId);

    expect(await p.readHostedPayment(started.paymentId)).toEqual({ status: "pending", paymentId: started.paymentId });
    expect(p.takeWebhooks(), "nothing is queued while the payer hasn't paid").toEqual([]);

    p.completeHostedPayment(started.paymentId, "succeed");
    const read = await p.readHostedPayment(started.paymentId);
    if (read.status !== "paid") throw new Error(`reads ${read.status}, not paid`);
    expect(read.paymentId).toBe(started.paymentId);
    expect(read.amountHalalas).toBe(12_500);
    expect(read.token).toMatch(TOK_ID);
    expect(Object.keys(read.card).sort()).toEqual(["brand", "expMonth", "expYear", "last4"]);
    expect(read.card.last4).toMatch(/^\d{4}$/);
    expect(read.card.expMonth).toBeGreaterThanOrEqual(1);
    expect(read.card.expMonth).toBeLessThanOrEqual(12);
    expect(String(read.card.expYear)).toMatch(/^\d{4}$/);
    // The default card, from the spec: expYear is the UTC year of now() plus 3.
    expect(read.card).toEqual({ brand: "visa", last4: "1111", expMonth: 12, expYear: 2034 });

    const sent = events(p.takeWebhooks());
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "payment.paid", paymentId: started.paymentId, amountHalalas: 12_500 });

    expect(() => p.completeHostedPayment(started.paymentId, "succeed"), "a second complete").toThrow();
    expect(() => p.completeHostedPayment(started.paymentId, "decline"), "a complete after the payment is paid").toThrow();
    expect(await p.readHostedPayment("pay_fake_zzzzzzzz_99")).toEqual({ status: "not_found" });
    expect(() => p.completeHostedPayment("pay_fake_zzzzzzzz_99", "succeed"), "completing an unknown id").toThrow();
    expect(p.takeWebhooks(), "the failed completes queued nothing").toEqual([]);

    for (const amountHalalas of [0, -1, 1.5, Number.NaN, "100" as unknown as number]) {
      await expectRejects(() => p.startHostedPayment({ amountHalalas, description: "x", callbackUrl: CALLBACK }));
    }
    for (const callbackUrl of ["ftp://x", "/relative"]) {
      await expectRejects(() => p.startHostedPayment({ amountHalalas: 100, description: "x", callbackUrl }));
    }
    expect(p.takeWebhooks(), "the bad requests queued nothing").toEqual([]);
  });

  it("T2: a declined hosted payment reads declined with code card_declined and no token; an abandoned one stays pending", async () => {
    const p = await make();
    const started = await p.startHostedPayment({ amountHalalas: 4000, description: "x", callbackUrl: CALLBACK });
    p.completeHostedPayment(started.paymentId, "decline");
    const read = await p.readHostedPayment(started.paymentId);
    expect(read).toEqual({ status: "declined", paymentId: started.paymentId, code: "card_declined" });
    expect("token" in read, "a declined payment has a token key").toBe(false);
    const sent = events(p.takeWebhooks());
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "payment.failed", paymentId: started.paymentId });

    const abandoned = await p.startHostedPayment({ amountHalalas: 4000, description: "x", callbackUrl: CALLBACK });
    expect(await p.readHostedPayment(abandoned.paymentId)).toEqual({ status: "pending", paymentId: abandoned.paymentId });
    expect(await p.readHostedPayment(abandoned.paymentId), "still pending on a second read").toEqual({
      status: "pending",
      paymentId: abandoned.paymentId,
    });
  });

  it("T3: a charge with a minted token is paid, a repeated key returns the first result and charges nothing more, a conflicting key throws", async () => {
    const p = await make();
    const hosted = await hostedPaid(p);
    p.takeWebhooks();
    const other = await mintToken(p);

    const first = await p.charge(req(hosted.token, 1000, "k1"));
    expect(first).toEqual({ status: "paid", paymentId: expect.stringMatching(PAY_ID), amountHalalas: 1000 });
    if (first.status !== "paid") throw new Error("unreachable");
    expect(first.paymentId, "a charge gets a new payment id").not.toBe(hosted.paymentId);
    const sent = events(p.takeWebhooks());
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "payment.paid", paymentId: first.paymentId, amountHalalas: 1000 });

    expect(await p.charge(req(hosted.token, 1000, "k1")), "the same key, token and amount").toEqual(first);
    expect(p.takeWebhooks(), "a repeat queues nothing").toEqual([]);

    const second = await p.charge(req(hosted.token, 1000, "k2"));
    if (second.status !== "paid") throw new Error(`a new key gave ${second.status}`);
    expect(second.paymentId, "a new key gives a new payment").not.toBe(first.paymentId);
    p.takeWebhooks();

    // Every one of these throws, and none of them takes the queued decline.
    const throwing: [string, () => Promise<ChargeResult>][] = [
      ["the same key with a different amount", () => p.charge(req(hosted.token, 1001, "k1"))],
      ["the same key with a different token", () => p.charge(req(other, 1000, "k1"))],
      ["an empty key", () => p.charge(req(hosted.token, 1000, ""))],
      ["an empty token", () => p.charge(req("", 1000))],
      ["amount 0", () => p.charge(req(hosted.token, 0))],
      ["amount -1", () => p.charge(req(hosted.token, -1))],
      ["amount 1.5", () => p.charge(req(hosted.token, 1.5))],
      ["amount NaN", () => p.charge(req(hosted.token, Number.NaN))],
    ];
    for (const [label, call] of throwing) {
      p.queueChargeOutcomes("decline");
      await expectRejects(call);
      expect(p.takeWebhooks(), `${label}: nothing is queued`).toEqual([]);
      const next = await p.charge(req(hosted.token, 700));
      expect(next.status, `${label}: the next new-key charge takes the queued decline`).toBe("declined");
      p.takeWebhooks();
    }
  });

  it("T4: a timeout takes the charge and loses the answer; a retry with the same key finds it paid", async () => {
    const p = await make();
    const token = await mintToken(p);
    p.queueChargeOutcomes("timeout");

    const first = await p.charge(req(token, 2500, "kt"));
    expect(first).toEqual({ status: "unknown" });
    const sent = events(p.takeWebhooks());
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "payment.paid", amountHalalas: 2500 });
    expect(sent[0].paymentId).toMatch(PAY_ID);

    const retry = await p.charge(req(token, 2500, "kt"));
    expect(retry).toEqual({ status: "paid", paymentId: sent[0].paymentId, amountHalalas: 2500 });
    expect(p.takeWebhooks(), "the retry queues nothing").toEqual([]);

    const fresh = await p.charge(req(token, 2500, "kt-new"));
    expect(fresh.status, "the queue is empty, so a new key succeeds").toBe("paid");
    if (fresh.status !== "paid") throw new Error("unreachable");
    expect(fresh.paymentId, "a new key is a different payment").not.toBe(sent[0].paymentId);
  });

  it("T5: a queued decline declines with card_declined and a payment id; outcomes are used in order, then the queue is empty", async () => {
    const p = await make();
    const token = await mintToken(p);
    p.queueChargeOutcomes("decline");
    const first = await p.charge(req(token, 900, "kd"));
    expect(first).toEqual({ status: "declined", paymentId: expect.stringMatching(PAY_ID), code: "card_declined" });
    if (first.status !== "declined") throw new Error("unreachable");
    const sent = events(p.takeWebhooks());
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "payment.failed", paymentId: first.paymentId });
    expect(await p.charge(req(token, 900, "kd")), "the same key").toEqual(first);
    expect(p.takeWebhooks(), "a repeat queues nothing").toEqual([]);

    p.queueChargeOutcomes("decline", "succeed", "timeout");
    const results = [
      await p.charge(req(token, 500)),
      await p.charge(req(token, 500)),
      await p.charge(req(token, 500)),
      await p.charge(req(token, 500)),
    ];
    expect(results.map((r) => r.status)).toEqual(["declined", "paid", "unknown", "paid"]);
  });

  it("T6: a token the instance never minted, even another instance's, is declined with unknown_token and takes no queued outcome", async () => {
    const p = await make();
    const q = await make();
    const foreign = await mintToken(q);
    const real = await mintToken(p);
    p.queueChargeOutcomes("decline");

    for (const token of ["tok_fake_zzzzzzzz_1", foreign]) {
      const result = await p.charge(req(token, 1000));
      expect(result).toEqual({ status: "declined", paymentId: expect.stringMatching(PAY_ID), code: "unknown_token" });
      const sent = events(p.takeWebhooks());
      expect(sent).toHaveLength(1);
      expect(sent[0].type).toBe("payment.failed");
    }
    const next = await p.charge(req(real, 1000));
    expect(next, "the queued decline is still there").toMatchObject({ status: "declined", code: "card_declined" });
  });

  it("T7: refunds come in parts up to what was paid, and never beyond; unpaid and unknown payments are refused", async () => {
    const p = await make();
    const token = await mintToken(p);
    const charged = await p.charge(req(token, 1000));
    if (charged.status !== "paid") throw new Error("unreachable");
    p.takeWebhooks();

    expect(await p.refund(charged.paymentId, 400)).toEqual({ status: "refunded", paymentId: charged.paymentId, amountHalalas: 400 });
    expect(await p.refund(charged.paymentId, 600)).toEqual({ status: "refunded", paymentId: charged.paymentId, amountHalalas: 600 });
    expect(await p.refund(charged.paymentId, 1)).toEqual({ status: "refused", reason: "exceeds_paid" });
    const sent = events(p.takeWebhooks());
    expect(sent.map((e) => [e.type, e.paymentId, e.amountHalalas]), "each refund queues one event, the refusal none").toEqual([
      ["payment.refunded", charged.paymentId, 400],
      ["payment.refunded", charged.paymentId, 600],
    ]);

    const fresh = await p.charge(req(token, 1000));
    if (fresh.status !== "paid") throw new Error("unreachable");
    p.takeWebhooks();
    expect(await p.refund(fresh.paymentId, 1001)).toEqual({ status: "refused", reason: "exceeds_paid" });

    p.queueChargeOutcomes("decline");
    const declined = await p.charge(req(token, 1000));
    if (declined.status !== "declined") throw new Error("unreachable");
    p.takeWebhooks();
    expect(await p.refund(declined.paymentId, 100)).toEqual({ status: "refused", reason: "not_paid" });

    const pending = await p.startHostedPayment({ amountHalalas: 800, description: "x", callbackUrl: CALLBACK });
    expect(await p.refund(pending.paymentId, 100)).toEqual({ status: "refused", reason: "not_paid" });
    expect(await p.refund("pay_fake_zzzzzzzz_99", 100)).toEqual({ status: "refused", reason: "not_found" });

    for (const amount of [0, -1, 1.5, Number.NaN]) {
      await expectRejects(() => p.refund(fresh.paymentId, amount));
    }
    expect(p.takeWebhooks(), "refusals and bad amounts queue nothing").toEqual([]);

    const hosted = await hostedPaid(p, 3000);
    p.takeWebhooks();
    expect(await p.refund(hosted.paymentId, 3000), "a paid hosted payment can be refunded").toEqual({
      status: "refunded",
      paymentId: hosted.paymentId,
      amountHalalas: 3000,
    });
    expect(events(p.takeWebhooks()).map((e) => [e.type, e.amountHalalas])).toEqual([["payment.refunded", 3000]]);
  });

  it("T8: every delivery verifies to its event; a changed body, a missing, wrong, upper-case or short signature, another instance's delivery or a body with an added field verifies to null", async () => {
    const p = await make();
    const other = await make();
    await scenario(p);
    await scenario(other);
    const deliveries = p.takeWebhooks();
    const foreign = other.takeWebhooks();
    expect(deliveries).toHaveLength(3);

    for (const d of deliveries) {
      expect(d.headers["content-type"]).toBe("application/json");
      expect(d.headers["x-fake-signature"], "a lowercase hex HMAC-SHA256").toMatch(/^[0-9a-f]{64}$/);
      const event = await p.verifyWebhook(d.body, new Headers(d.headers));
      expect(event).toEqual(JSON.parse(d.body));
      expect(Object.keys(event ?? {}).sort()).toEqual(["amountHalalas", "id", "occurredAt", "paymentId", "type"]);
    }

    const d = deliveries[0];
    const sig = d.headers["x-fake-signature"];
    const { "x-fake-signature": _removed, ...unsigned } = d.headers;
    void _removed;
    const flipped = d.body.slice(0, 12) + String.fromCharCode(d.body.charCodeAt(12) ^ 1) + d.body.slice(13);
    const cases: [string, string, Record<string, string>][] = [
      ["one character of the body changed", flipped, d.headers],
      ["the signature header removed", d.body, unsigned],
      ["the signature replaced by 64 zeros", d.body, { ...d.headers, "x-fake-signature": "0".repeat(64) }],
      ["the signature in upper case", d.body, { ...d.headers, "x-fake-signature": sig.toUpperCase() }],
      ["the signature with a character dropped", d.body, { ...d.headers, "x-fake-signature": sig.slice(1) }],
      ["a delivery from a second instance", foreign[0].body, foreign[0].headers],
      ["the instance's own body with an added field", JSON.stringify({ ...JSON.parse(d.body), extra: 1 }), d.headers],
      ["an empty body", "", d.headers],
      ["a body that isn't JSON", "not json at all", d.headers],
    ];
    for (const [label, body, headers] of cases) {
      await expect(p.verifyWebhook(body, new Headers(headers)), label).resolves.toBeNull();
    }
    // The control: the same delivery, untouched, still verifies.
    expect(await p.verifyWebhook(d.body, new Headers(d.headers))).toEqual(JSON.parse(d.body));
  });

  it("T9: duplicate deliveries follow each delivery as a byte-identical copy, both verify to one event id, and the queue empties", async () => {
    const p = await make();
    await scenario(p);
    const doubled = p.takeWebhooks({ duplicate: true });
    expect(doubled).toHaveLength(6);
    for (let i = 0; i < 6; i += 2) {
      expect(doubled[i + 1].body, `copy ${i / 2}: body`).toBe(doubled[i].body);
      expect(doubled[i + 1].headers, `copy ${i / 2}: headers`).toEqual(doubled[i].headers);
      const a = await p.verifyWebhook(doubled[i].body, new Headers(doubled[i].headers));
      const b = await p.verifyWebhook(doubled[i + 1].body, new Headers(doubled[i + 1].headers));
      expect(a).not.toBeNull();
      expect(a?.id).toBe(b?.id);
    }
    expect(p.takeWebhooks(), "a second take").toEqual([]);

    const plain = await make();
    await scenario(plain);
    const single = events(plain.takeWebhooks());
    expect(single).toHaveLength(3);
    expect(new Set(single.map((e) => e.id)).size, "three distinct event ids").toBe(3);
    for (const e of single) expect(e.id).toMatch(EVT_ID);
    expect(plain.takeWebhooks()).toEqual([]);
  });

  it("T10: with a clock that stands still the events still order by occurredAt; reversed delivers newest first, alone or doubled", async () => {
    const asOccurred = await make();
    await scenario(asOccurred);
    const forward = events(asOccurred.takeWebhooks());
    expect(forward.map((e) => e.type)).toEqual(["payment.paid", "payment.paid", "payment.refunded"]);
    expect(forward.map((e) => e.occurredAt)).toEqual([0, 1, 2].map((ms) => new Date(T0 + ms).toISOString()));

    const reversed = await make();
    await scenario(reversed);
    const back = events(reversed.takeWebhooks({ order: "reversed" }));
    expect(back.map((e) => e.type)).toEqual(["payment.refunded", "payment.paid", "payment.paid"]);
    expect(back.map((e) => e.amountHalalas)).toEqual([300, 1000, 2000]);
    const times = back.map((e) => Date.parse(e.occurredAt));
    expect(times[0] > times[1] && times[1] > times[2], `occurredAt strictly decreasing: ${times.join(", ")}`).toBe(true);

    const both = await make();
    await scenario(both);
    const doubled = events(both.takeWebhooks({ duplicate: true, order: "reversed" }));
    expect(doubled).toHaveLength(6);
    expect(doubled.map((e) => e.type)).toEqual([
      "payment.refunded",
      "payment.refunded",
      "payment.paid",
      "payment.paid",
      "payment.paid",
      "payment.paid",
    ]);
    expect(doubled.map((e) => e.amountHalalas)).toEqual([300, 300, 1000, 1000, 2000, 2000]);
    for (let i = 0; i < 6; i += 2) expect(doubled[i].id, `delivery ${i / 2} is doubled in place`).toBe(doubled[i + 1].id);
    expect(new Set(doubled.map((e) => e.id)).size).toBe(3);
  });

  it("T11: no card number passes through: results, deliveries and extra card fields hold no run of 12 digits, a bad card throws, and the source names no pan, cvc or card number", async () => {
    // The helper, with its planted controls.
    const DIGIT_RUN = /[0-9]{12,}/;
    const flagged = (s: string) => DIGIT_RUN.test(s);
    expect(flagged("4111111111111111")).toBe(true);
    expect(flagged('{"card":"5123450000000008"}')).toBe(true);
    expect(flagged("2031-03-01T12:00:00.000Z")).toBe(false);
    expect(flagged("pay_fake_abcdefgh_12")).toBe(false);

    // Every result of T1 to T7 and every delivery body.
    const p = await make();
    const seen: unknown[] = [];
    const started = await p.startHostedPayment({ amountHalalas: 5000, description: "x", callbackUrl: CALLBACK });
    seen.push(started, await p.readHostedPayment(started.paymentId));
    p.completeHostedPayment(started.paymentId, "succeed");
    const paid = await p.readHostedPayment(started.paymentId);
    seen.push(paid);
    if (paid.status !== "paid") throw new Error("unreachable");
    const lost = await p.startHostedPayment({ amountHalalas: 5000, description: "x", callbackUrl: CALLBACK });
    p.completeHostedPayment(lost.paymentId, "decline");
    seen.push(await p.readHostedPayment(lost.paymentId), await p.readHostedPayment("pay_fake_zzzzzzzz_99"));
    p.queueChargeOutcomes("succeed", "decline", "timeout");
    const results = [
      await p.charge(req(paid.token, 1000, "k-a")),
      await p.charge(req(paid.token, 1000, "k-b")),
      await p.charge(req(paid.token, 1000, "k-c")),
      await p.charge(req(paid.token, 1000, "k-c")),
      await p.charge(req("tok_fake_zzzzzzzz_1", 1000, "k-d")),
    ];
    seen.push(...results);
    const first = results[0];
    if (first.status !== "paid") throw new Error("unreachable");
    seen.push(
      await p.refund(first.paymentId, 400),
      await p.refund(first.paymentId, 700),
      await p.refund("pay_fake_zzzzzzzz_99", 1),
    );
    expect(seen.length).toBeGreaterThan(10);
    for (const result of seen) expect(flagged(JSON.stringify(result)), JSON.stringify(result)).toBe(false);
    const bodies = p.takeWebhooks().map((d) => d.body);
    expect(bodies.length).toBeGreaterThan(5);
    for (const body of bodies) expect(flagged(body), body).toBe(false);

    // Extra card fields are dropped.
    const q = await make();
    const withExtras = await q.startHostedPayment({ amountHalalas: 100, description: "x", callbackUrl: CALLBACK });
    q.completeHostedPayment(withExtras.paymentId, "succeed", {
      brand: "visa",
      last4: "4242",
      expMonth: 1,
      expYear: 2031,
      number: "4242424242424242",
      cvc: "123",
    } as MaskedCard);
    const read = await q.readHostedPayment(withExtras.paymentId);
    if (read.status !== "paid") throw new Error("unreachable");
    expect(read.card).toEqual({ brand: "visa", last4: "4242", expMonth: 1, expYear: 2031 });
    expect(Object.keys(read.card).sort()).toEqual(["brand", "expMonth", "expYear", "last4"]);
    expect(flagged(JSON.stringify(read))).toBe(false);
    expect(JSON.stringify(read)).not.toContain("4242424242424242");
    expect(q.takeWebhooks().map((d) => flagged(d.body))).toEqual([false]);

    // A malformed card throws.
    const badCards: [string, Partial<MaskedCard>][] = [
      ["last4 of two digits", { last4: "42" }],
      ["last4 that isn't digits", { last4: "abcd" }],
      ["expMonth 13", { expMonth: 13 }],
      ["expYear of two digits", { expYear: 31 }],
    ];
    for (const [label, patch] of badCards) {
      const r = await make();
      const h = await r.startHostedPayment({ amountHalalas: 100, description: "x", callbackUrl: CALLBACK });
      const card = { brand: "visa", last4: "4242", expMonth: 1, expYear: 2031, ...patch };
      expect(() => r.completeHostedPayment(h.paymentId, "succeed", card), label).toThrow();
    }

    // The source names none of them.
    const IDENTIFIER = /\b(pan|cvc|cvv|cardNumber|card_number)\b/i;
    expect(IDENTIFIER.test("const cvc = 1;")).toBe(true);
    expect(IDENTIFIER.test("const cardNumber = 1;")).toBe(true);
    expect(IDENTIFIER.test("const last4 = 1;")).toBe(false);
    const files = readdirSync(PAYMENTS_DIR).filter((f) => f.endsWith(".ts")).sort();
    expect(files).toEqual(["fake.ts", "index.ts", "types.ts"]);
    for (const f of files) {
      const hit = readFileSync(path.join(PAYMENTS_DIR, f), "utf8").split("\n").findIndex((line) => IDENTIFIER.test(line));
      expect(hit, `${f}: a line naming a card number, cvc or pan`).toBe(-1);
    }
  });
});
