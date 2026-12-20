import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

// T13 of #142 (Cancel a subscription), part 142b-0: the fake provider's
// deleteSavedCard, written before the implementation, in a separate session,
// from the approved spec (v2). PR 142b-0 ships it with no deleteSavedCard in
// lib/server/payments/, so every test here is red on main by design, until
// 142b merges. No database and no server.
//
// What T13 does on main: the fake has no `deleteSavedCard` and no
// `queueCardRemovalOutcomes`, so the first call on the first minted token
// throws "p.deleteSavedCard is not a function".
//
// The module is imported by a computed path, so `tsc` doesn't resolve it and
// typecheck stays green on main. `server-only` is mocked (#135 D14): the real
// one throws outside a bundler's server build. The helpers are copied from
// payments-fake.test.ts; nothing is shared.

vi.mock("server-only", () => ({}));

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FAKE = path.join(ROOT, "lib", "server", "payments", "fake.ts");
const PAYMENTS_DIR = path.join(ROOT, "lib", "server", "payments");

type HostedResult =
  | { status: "paid"; paymentId: string; amountHalalas: number; token: string }
  | { status: "pending"; paymentId: string }
  | { status: "declined"; paymentId: string; code: string }
  | { status: "not_found" };
type ChargeResult =
  | { status: "paid"; paymentId: string; amountHalalas: number }
  | { status: "declined"; paymentId: string; code: string }
  | { status: "unknown" };
type CardRemovalResult = { status: "deleted" } | { status: "not_found" };
type WebhookEvent = { id: string; type: string; paymentId: string; amountHalalas: number; occurredAt: string };
type Delivery = { body: string; headers: Record<string, string> };
type Fake = {
  startHostedPayment(req: { amountHalalas: number; description: string; callbackUrl: string }): Promise<{ paymentId: string }>;
  readHostedPayment(paymentId: string): Promise<HostedResult>;
  charge(req: { token: string; amountHalalas: number; description: string; idempotencyKey: string }): Promise<ChargeResult>;
  deleteSavedCard(token: unknown): Promise<CardRemovalResult>;
  queueChargeOutcomes(...outcomes: ("succeed" | "decline" | "timeout")[]): void;
  queueCardRemovalOutcomes(...outcomes: ("succeed" | "fail")[]): void;
  completeHostedPayment(paymentId: string, outcome: "succeed" | "decline"): void;
  takeWebhooks(): Delivery[];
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

/** A minted token, with the webhooks of getting it already taken. */
async function mintToken(p: Fake): Promise<string> {
  const started = await p.startHostedPayment({ amountHalalas: 5000, description: "hosted", callbackUrl: CALLBACK });
  p.completeHostedPayment(started.paymentId, "succeed");
  const read = await p.readHostedPayment(started.paymentId);
  if (read.status !== "paid") throw new Error(`mintToken: the payment reads ${read.status}`);
  p.takeWebhooks();
  return read.token;
}

let keyCounter = 0;
/** A charge request with a key never used before. */
const req = (token: string, amountHalalas = 1000) => ({
  token,
  amountHalalas,
  description: "session",
  idempotencyKey: `key-${++keyCounter}`,
});

describe("the fake provider's card removal (#142)", () => {
  it("T13: deleteSavedCard deletes a minted token once (then not_found), stops charges with unknown_token without using a queued outcome, throws on a bad token, and follows its own queue of fail and succeed", async () => {
    // Fails if a deletion doesn't stop charges, or a failure deletes.
    const p = await make();

    // A minted token is deleted; a charge with it is then declined unknown_token.
    const token = await mintToken(p);
    p.queueChargeOutcomes("decline");
    expect(await p.deleteSavedCard(token)).toEqual({ status: "deleted" });
    const after = await p.charge(req(token));
    if (after.status !== "declined") throw new Error(`a charge with a deleted token is ${after.status}`);
    expect(after.code).toBe("unknown_token");
    const sent = events(p.takeWebhooks());
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "payment.failed", paymentId: after.paymentId, amountHalalas: 1000 });

    // The queued charge outcome ("decline") was not used by that charge: the next
    // live token is declined with card_declined, which is the queued outcome.
    const live = await mintToken(p);
    const next = await p.charge(req(live));
    if (next.status !== "declined") throw new Error(`the queued decline was used up: the charge is ${next.status}`);
    expect(next.code).toBe("card_declined");
    p.takeWebhooks();

    // The same token again, another instance's token, and a made-up one.
    expect(await p.deleteSavedCard(token)).toEqual({ status: "not_found" });
    const other = await make();
    const foreign = await mintToken(other);
    expect(await p.deleteSavedCard(foreign)).toEqual({ status: "not_found" });
    expect(await other.charge(req(foreign)), "a not_found deletion deleted nothing elsewhere").toMatchObject({ status: "paid" });
    expect(await p.deleteSavedCard("tok_fake_zzzzzzzz_99")).toEqual({ status: "not_found" });

    // An empty string and a non-string throw.
    await expectRejects(() => p.deleteSavedCard(""));
    await expectRejects(() => p.deleteSavedCard(undefined));
    await expectRejects(() => p.deleteSavedCard(null));
    await expectRejects(() => p.deleteSavedCard(42));
    await expectRejects(() => p.deleteSavedCard({ token: "x" }));

    // The removal queue: fail then succeed.
    const q = await make();
    const held = await mintToken(q);
    q.queueCardRemovalOutcomes("fail", "succeed");
    await expect(q.deleteSavedCard(held)).rejects.toThrow("card removal failed");
    expect(await q.charge(req(held)), "a failed removal deletes nothing: the token still charges").toMatchObject({ status: "paid" });
    expect(await q.deleteSavedCard(held), "the second call takes 'succeed' and deletes").toEqual({ status: "deleted" });
    const gone = await q.charge(req(held));
    expect(gone).toMatchObject({ status: "declined", code: "unknown_token" });
    // An empty queue succeeds.
    const fresh = await mintToken(q);
    expect(await q.deleteSavedCard(fresh)).toEqual({ status: "deleted" });

    // The two queues don't affect each other.
    const r = await make();
    const rt = await mintToken(r);
    r.queueCardRemovalOutcomes("fail");
    r.queueChargeOutcomes("decline");
    await expect(r.deleteSavedCard(rt)).rejects.toThrow("card removal failed");
    expect(await r.charge(req(rt)), "the removal's 'fail' didn't use the charge queue's 'decline' (that is for this charge)").toMatchObject({
      status: "declined",
      code: "card_declined",
    });
    expect(await r.deleteSavedCard(rt), "the charge didn't use the removal queue's 'fail' (it was already used); this call deletes").toEqual({
      status: "deleted",
    });
    const s = await make();
    const st = await mintToken(s);
    s.queueChargeOutcomes("decline");
    s.queueCardRemovalOutcomes("succeed");
    expect(await s.deleteSavedCard(st), "a charge outcome doesn't fail the removal").toEqual({ status: "deleted" });
    const st2 = await mintToken(s);
    expect(await s.charge(req(st2)), "a removal outcome didn't use up the charge queue's 'decline'").toMatchObject({
      status: "declined",
      code: "card_declined",
    });
  });

  it("T13: #135's source scan still passes on fake.ts and types.ts: no run of 12 digits and no pan, cvc or card-number name", () => {
    // The helper, with its planted controls.
    const DIGIT_RUN = /[0-9]{12,}/;
    const IDENTIFIER = /\b(pan|cvc|cvv|cardNumber|card_number)\b/i;
    expect(DIGIT_RUN.test("4111111111111111")).toBe(true);
    expect(DIGIT_RUN.test("tok_fake_abcdefgh_12")).toBe(false);
    expect(IDENTIFIER.test("const cvc = 1;")).toBe(true);
    expect(IDENTIFIER.test("const last4 = 1;")).toBe(false);

    const files = readdirSync(PAYMENTS_DIR).filter((f) => f.endsWith(".ts")).sort();
    expect(files).toEqual(["fake.ts", "index.ts", "types.ts"]);
    for (const f of ["fake.ts", "types.ts"]) {
      const lines = readFileSync(path.join(PAYMENTS_DIR, f), "utf8").split("\n");
      expect(lines.findIndex((line) => DIGIT_RUN.test(line)), `${f}: a line with a run of 12 digits`).toBe(-1);
      expect(lines.findIndex((line) => IDENTIFIER.test(line)), `${f}: a line naming a card number, cvc or pan`).toBe(-1);
    }
    // The scan is only worth anything when the new method is in the file it scans.
    expect(readFileSync(path.join(PAYMENTS_DIR, "types.ts"), "utf8")).toContain("deleteSavedCard");
  });
});
