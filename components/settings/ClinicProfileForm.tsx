"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { ApiError, apiSend } from "@/lib/api";
import { useToast } from "@/components/ui/ToastProvider";
import { REFUSED } from "@/lib/readOnly";
import type { ClinicProfile } from "@/lib/types";

/** The server's error codes, in Arabic (#267). No client-side validation. */
const MESSAGES: Record<string, string> = {
  invalid_name: "اكتب اسم العيادة، ١٠٠ حرف على الأكثر.",
  invalid_phone: "اكتب رقم هاتف صحيحاً مع رمز الدولة.",
  invalid_address: "اكتب عنوان العيادة في سطر واحد، ٣٠٠ حرف على الأكثر.",
  forbidden: "هذه الصفحة لمالك العيادة فقط.",
  clinic_read_only: REFUSED,
};

const NETWORK = "تعذّر الاتصال. تحقّق من الشبكة وأعد المحاولة.";
const GENERIC = "حدث خطأ. أعد المحاولة.";

function messageFor(e: unknown): string {
  if (e instanceof ApiError) return MESSAGES[e.code] ?? GENERIC;
  return NETWORK;
}

const ALERT = { color: "var(--danger)", fontSize: 13, marginBottom: 10 } as const;
const TITLE = { marginBottom: 14 } as const;
const HINT = { color: "var(--muted)", fontSize: 13, marginBottom: 13 } as const;

/** A profile as the inputs hold it: a value never filled in is empty. */
const toForm = (p: ClinicProfile) => ({ name: p.name, phone: p.phone ?? "", address: p.address ?? "" });

/**
 * The owner's clinic profile form (#267): name, phone and address, saved
 * together. After a save the route is refreshed, so the sidebar, which the
 * server layout renders, takes the new name without a page load.
 */
export function ClinicProfileForm({ initial, readOnly }: { initial: ClinicProfile; readOnly: boolean }) {
  const toast = useToast();
  const router = useRouter();
  const [form, setForm] = useState(() => toForm(initial));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const save = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy || readOnly) return;
    setBusy(true);
    setError("");
    let saved: ClinicProfile;
    try {
      saved = (await apiSend<{ profile: ClinicProfile }>("/api/clinic/profile", "PUT", form)).profile;
    } catch (err) {
      setError(messageFor(err));
      setBusy(false);
      return;
    }
    setBusy(false);
    setForm(toForm(saved));
    toast("حُفظت بيانات العيادة.");
    router.refresh();
  };

  return (
    <div className="card">
      <h3 style={TITLE}>بيانات العيادة</h3>
      <form onSubmit={save} noValidate>
        <div className="field">
          <label htmlFor="clinic-name">اسم العيادة</label>
          <input
            id="clinic-name"
            type="text"
            readOnly={readOnly || busy}
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
        </div>
        <div className="field">
          <label htmlFor="clinic-phone">رقم الهاتف</label>
          <input
            id="clinic-phone"
            type="tel"
            dir="ltr"
            readOnly={readOnly || busy}
            value={form.phone}
            onChange={(e) => setForm({ ...form, phone: e.target.value })}
          />
        </div>
        <p style={HINT}>
          اكتب الرقم مع رمز الدولة (يبدأ بـ <span dir="ltr">+966</span>)، للجوال أو الهاتف الثابت.
        </p>
        <div className="field">
          <label htmlFor="clinic-address">العنوان</label>
          <input
            id="clinic-address"
            type="text"
            readOnly={readOnly || busy}
            value={form.address}
            onChange={(e) => setForm({ ...form, address: e.target.value })}
          />
        </div>
        {error && (
          <p role="alert" style={ALERT}>
            {error}
          </p>
        )}
        <button type="submit" className="btn btn-primary" disabled={busy || readOnly}>
          حفظ
        </button>
      </form>
    </div>
  );
}
