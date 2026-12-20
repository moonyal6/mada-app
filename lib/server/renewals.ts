import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import { beginRenewal, cancelCardsDue, recordRenewalDeclined, recordRenewalPaid, removeCancelledCard, renewalsDue, withRenewalsLock } from "@/lib/server/db";
import { paymentProvider } from "@/lib/server/payments";

// The renewal pass (#139), then the removal of cancelled clinics' saved cards (#142). Log lines carry a clinic id and fixed words only:
// never a begin answer, a token, an error message from outside this file, or a
// provider answer.

const KEYS = ["renewed", "past_due", "declined", "no_card", "pending", "not_applied", "skipped", "failed", "cards_removed", "cards_failed"] as const;
export type RenewalCounts = Record<(typeof KEYS)[number], number>;

const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();

/** `off` when no usable secret is set, `ok` for a matching bearer token, else `refused`. */
export function renewalsAccess(request: Request): "off" | "ok" | "refused" {
  const secret = (process.env.MADA_RENEWALS_SECRET ?? "").trim();
  if (secret.length < 32) return "off";
  const m = /^Bearer (.*)$/i.exec(request.headers.get("authorization") ?? "");
  if (!m) return "refused";
  return timingSafeEqual(digest(m[1]), digest(secret)) ? "ok" : "refused";
}

const SAFE_DETAIL = /^renewal_\w+ (failed: \w+|returned an unexpected result)$/;

async function one(id: string, counts: RenewalCounts): Promise<void> {
  try {
    const b = await beginRenewal(id);
    if (b.status === "not_due" || b.status === "settled" || b.status === "already_failed") {
      counts.skipped++;
      return;
    }
    if (b.status === "not_billable") {
      counts.skipped++;
      console.error(`[payments] renewal not billable: ${id}`);
      return;
    }
    if (b.status === "no_card") {
      counts.no_card++;
      return;
    }
    let r;
    try {
      r = await paymentProvider().charge({
        token: b.token,
        amountHalalas: b.amountHalalas,
        description: b.description,
        idempotencyKey: b.idempotencyKey,
      });
    } catch {
      r = { status: "unknown" as const };
    }
    if (r.status === "unknown") {
      counts.pending++;
      console.error(`[payments] renewal charge unanswered: ${id}`);
      return;
    }
    if (r.status === "paid") {
      const answer = await recordRenewalPaid(b.attemptId, r.paymentId, r.amountHalalas);
      if (answer === "renewed" || answer === "already_paid") counts.renewed++;
      else if (answer === "unknown_attempt") {
        counts.failed++;
        console.error(`[payments] renewal failed: ${id} (renewal_paid unknown_attempt)`);
      } else {
        counts.not_applied++;
        console.error(`[payments] renewal not applied: ${id} (${answer})`);
      }
      return;
    }
    const answer = await recordRenewalDeclined(b.attemptId, r.paymentId, r.code);
    if (answer === "past_due") counts.past_due++;
    else if (answer === "declined" || answer === "already") counts.declined++;
    else if (answer === "conflict") {
      counts.not_applied++;
      console.error(`[payments] renewal not applied: ${id} (${answer})`);
    } else {
      counts.failed++;
      console.error(`[payments] renewal failed: ${id} (renewal_declined unknown_attempt)`);
    }
  } catch (e) {
    counts.failed++;
    const message = e instanceof Error ? e.message : "";
    console.error(`[payments] renewal failed: ${id} (${SAFE_DETAIL.test(message) ? message : "unexpected error"})`);
  }
}

async function removeCard(id: string, counts: RenewalCounts): Promise<void> {
  try {
    const r = await removeCancelledCard(id, async (t) => {
      await paymentProvider().deleteSavedCard(t);
    });
    if (r === "removed") counts.cards_removed++;
    else if (r === "not_due") counts.skipped++;
    else {
      counts.cards_failed++;
      console.error(`[payments] card removal failed: ${id}`);
    }
  } catch {
    counts.cards_failed++;
    console.error(`[payments] card removal failed: ${id}`);
  }
}

/** Charges every due renewal, one clinic at a time; "running" when another pass holds the lock. */
export async function runRenewals(): Promise<RenewalCounts | "running"> {
  const counts = Object.fromEntries(KEYS.map((k) => [k, 0])) as RenewalCounts;
  return withRenewalsLock(async () => {
    const ids = await renewalsDue();
    for (const id of ids) await one(id, counts);
    for (const id of await cancelCardsDue()) await removeCard(id, counts);
    return counts;
  });
}
