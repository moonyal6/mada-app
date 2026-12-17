"use client";

import { useState } from "react";
import { apiFetch } from "@/lib/api";
import { useToast } from "@/components/ui/ToastProvider";

const BUTTON = "تصدير بيانات العيادة";
const DONE = "تم تنزيل ملف بيانات العيادة.";
const EXPORT_REFUSED = "تعذّر تصدير بيانات العيادة الآن. حاول مرة أخرى بعد قليل.";

/** Texts the team screen already uses, passed in so there is one wording of each. */
type Props = { forbidden: string; generic: string; network: string };

/**
 * Downloads the clinic's data as one file (#132). The button stays enabled
 * in read-only mode: taking records out is never refused.
 */
export function ExportButton({ forbidden, generic, network }: Props) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  async function run() {
    setBusy(true);
    try {
      const res = await apiFetch("/api/export", { cache: "no-store" });
      if (res.ok) {
        const blob = await res.blob();
        const name = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1] ?? "mada-export.json";
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        toast(DONE);
        return;
      }
      let code = "";
      try {
        code = ((await res.json()) as { error?: string }).error ?? "";
      } catch {
        /* non-JSON error body */
      }
      if (res.status === 503 && code === "access_not_recorded") toast(EXPORT_REFUSED);
      else if (res.status === 403 && code === "forbidden") toast(forbidden);
      else toast(generic);
    } catch {
      toast(network);
    } finally {
      setBusy(false);
    }
  }

  return (
    <button className="btn btn-ghost" onClick={run} disabled={busy}>
      {BUTTON}
    </button>
  );
}
