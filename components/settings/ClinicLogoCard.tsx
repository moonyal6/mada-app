"use client";

import { useRef, useState, type ChangeEvent } from "react";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { ApiError, apiFetch } from "@/lib/api";
import { useToast } from "@/components/ui/ToastProvider";
import { LOGO_MAX_BYTES } from "@/lib/clinicLogo";
import { REFUSED } from "@/lib/readOnly";

/** The server's error codes, in Arabic (#268). */
const MESSAGES: Record<string, string> = {
  invalid_image: "الملف ليس صورة PNG أو JPEG سليمة. اختر ملفاً آخر.",
  image_too_large: "حجم الصورة أكبر من ١ ميغابايت. اختر صورة أصغر.",
  invalid_dimensions: "أبعاد الصورة كبيرة. الحد ٤٠٩٦ بكسل للعرض وللارتفاع.",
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
// Tailwind's preflight sets `img { height: auto }`, so the size is set here.
const PREVIEW = { width: 240, height: 120, maxWidth: "100%", objectFit: "contain", marginBottom: 10 } as const;
const BUTTONS = { display: "flex", flexWrap: "wrap", gap: 10 } as const;

/**
 * The owner's clinic logo (#268): a preview, an upload and a removal. The file
 * itself is the request body. On an error the current preview stays.
 */
export function ClinicLogoCard({ initial, readOnly }: { initial: string | null; readOnly: boolean }) {
  const toast = useToast();
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const [version, setVersion] = useState(initial);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const send = async (method: "PUT" | "DELETE", body?: File) => {
    if (busy || readOnly) return;
    setBusy(true);
    setError("");
    let next: string | null;
    try {
      const res = await apiFetch("/api/clinic/logo", { method, body });
      const answer = (await res.json().catch(() => null)) as {
        logo?: { version: string } | null;
        error?: string;
      } | null;
      if (!res.ok || !answer) throw new ApiError(res.status, answer?.error ?? `http_${res.status}`);
      next = answer.logo?.version ?? null;
    } catch (err) {
      setError(messageFor(err));
      setBusy(false);
      return;
    }
    setBusy(false);
    setVersion(next);
    toast(method === "PUT" ? "حُفظ شعار العيادة." : "أُزيل شعار العيادة.");
    router.refresh();
  };

  const onPick = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ""; // so the same file can be picked again
    if (!file) return;
    if (file.size > LOGO_MAX_BYTES) {
      setError(MESSAGES.image_too_large);
      return;
    }
    void send("PUT", file);
  };

  return (
    <div className="card" data-clinic-logo>
      <h3 style={TITLE}>شعار العيادة</h3>
      {version ? (
        <Image
          src={`/api/clinic/logo?v=${version}`}
          alt="شعار العيادة الحالي"
          width={240}
          height={120}
          style={PREVIEW}
          unoptimized
          loading="eager"
        />
      ) : (
        <p style={HINT}>لم يُرفع شعار بعد.</p>
      )}
      <p style={HINT}>صورة PNG أو JPEG، حتى ١ ميغابايت و٤٠٩٦ بكسل للعرض وللارتفاع.</p>
      {error && (
        <p role="alert" style={ALERT}>
          {error}
        </p>
      )}
      <div style={BUTTONS}>
        <button type="button" className="btn btn-ghost" disabled={busy || readOnly} onClick={() => inputRef.current?.click()}>
          {version ? "تغيير الشعار" : "رفع شعار"}
        </button>
        {version && (
          <button type="button" className="btn btn-danger" disabled={busy || readOnly} onClick={() => void send("DELETE")}>
            إزالة الشعار
          </button>
        )}
      </div>
      <input ref={inputRef} id="clinic-logo" type="file" accept="image/png,image/jpeg" hidden onChange={onPick} />
    </div>
  );
}
