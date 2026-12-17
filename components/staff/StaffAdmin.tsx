"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, apiGet, apiSend } from "@/lib/api";
import { Icon } from "@/components/icons";
import { ExportButton } from "@/components/staff/ExportButton";
import { Drawer } from "@/components/ui/Drawer";
import { useToast } from "@/components/ui/ToastProvider";
import { REFUSED } from "@/lib/readOnly";
import type { SeatUsage, StaffMember } from "@/lib/types";

/** The server's error codes, in Arabic (#49). No client-side validation. */
const MESSAGES: Record<string, string> = {
  invalid_name: "اكتب اسم المعالج.",
  invalid_identifier: "تحقّق من الرقم أو البريد: اكتب رقم الجوال مع رمز الدولة، أو بريداً إلكترونياً صحيحاً.",
  identifier_taken: "هذا الرقم أو البريد مسجّل لحساب آخر.",
  identifier_deactivated: "هذا الرقم أو البريد لحساب موقوف في عيادتك. أعِد تفعيله من القائمة.",
  not_therapist: "لا يمكن إيقاف حساب المالك.",
  not_found: "لم يُعثر على هذا الحساب.",
  forbidden: "هذه الصفحة لمالك العيادة فقط.",
  clinic_read_only: REFUSED,
  seat_limit_reached: "لا يوجد مقعد متاح في عيادتك. أوقف حساباً نشطاً أو اطلب زيادة عدد المقاعد.",
};

/** The reactivate dialog's own wording, read before MESSAGES (#69). */
const REACTIVATE_MESSAGES: Record<string, string> = {
  not_therapist: "هذا الحساب ليس حساب معالج.",
};

const NETWORK = "تعذّر الاتصال. تحقّق من الشبكة وأعد المحاولة.";
const GENERIC = "حدث خطأ. أعد المحاولة.";

function messageFor(e: unknown, own: Record<string, string> = {}): string {
  if (e instanceof ApiError) return own[e.code] ?? MESSAGES[e.code] ?? GENERIC;
  return NETWORK;
}

// The name and contact columns get a floor, and the table scrolls sideways
// below it: on a phone the fixed columns would otherwise squeeze them to one
// character, because overflowWrap "anywhere" lets them break between letters.
const COLS = { gridTemplateColumns: "minmax(160px, 1.4fr) minmax(180px, 1.4fr) 70px 80px 120px", minWidth: 680 };
const SCROLL = { overflowX: "auto" } as const;
// #157: let the team toolbar wrap at phone width so the export and add buttons stay on screen.
const TOOLBAR = { flexWrap: "wrap" } as const;
const ALERT = { color: "var(--danger)", fontSize: 13, marginBottom: 10 } as const;
const EMPTY_FORM = { name: "", identifier: "" };

/**
 * The owner's team screen (#49): every account of the clinic, a form to add
 * a therapist by phone or email, and deactivation and reactivation (#69),
 * each behind a confirmation. Nothing is deleted.
 */
export function StaffAdmin() {
  const toast = useToast();
  const [staff, setStaff] = useState<StaffMember[]>([]);
  const [seats, setSeats] = useState<SeatUsage | null>(null);
  const [listError, setListError] = useState("");
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [formError, setFormError] = useState("");
  const [confirmFor, setConfirmFor] = useState<StaffMember | null>(null);
  const [reactivateFor, setReactivateFor] = useState<StaffMember | null>(null);
  const [confirmError, setConfirmError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    apiGet<{ staff: StaffMember[]; seats: SeatUsage }>("/api/staff")
      .then((r) => {
        setStaff(r.staff);
        setSeats(r.seats);
        setListError("");
      })
      .catch((e: unknown) => setListError(messageFor(e)));
  }, []);

  useEffect(load, [load]);

  const openAdd = () => {
    setForm(EMPTY_FORM);
    setFormError("");
    setAdding(true);
  };

  const add = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setFormError("");
    try {
      await apiSend("/api/staff", "POST", form);
    } catch (err) {
      setFormError(messageFor(err));
      setBusy(false);
      return;
    }
    setBusy(false);
    setAdding(false);
    setForm(EMPTY_FORM);
    toast("أُضيف المعالج. يستطيع الدخول الآن برقمه أو بريده.");
    load();
  };

  const openConfirm = (member: StaffMember) => {
    setConfirmError("");
    setConfirmFor(member);
  };

  const deactivate = async () => {
    if (!confirmFor || busy) return;
    setBusy(true);
    setConfirmError("");
    try {
      await apiSend(`/api/staff/${encodeURIComponent(confirmFor.id)}/deactivate`, "POST");
    } catch (err) {
      setConfirmError(messageFor(err));
      setBusy(false);
      return;
    }
    setBusy(false);
    setConfirmFor(null);
    toast("أُوقف الحساب وسُجّل خروجه من كل الأجهزة.");
    load();
  };

  const openReactivate = (member: StaffMember) => {
    setConfirmError("");
    setReactivateFor(member);
  };

  const reactivate = async () => {
    if (!reactivateFor || busy) return;
    setBusy(true);
    setConfirmError("");
    try {
      await apiSend(`/api/staff/${encodeURIComponent(reactivateFor.id)}/reactivate`, "POST");
    } catch (err) {
      setConfirmError(messageFor(err, REACTIVATE_MESSAGES));
      setBusy(false);
      return;
    }
    setBusy(false);
    setReactivateFor(null);
    toast("أُعيد تفعيل الحساب. يستطيع الدخول الآن برقمه أو بريده.");
    load();
  };

  // Who added the account and who made its current deactivation (#70), named
  // from the list itself: the actor is always an account of this clinic. An
  // id that isn't in the list shows nothing, and a row with neither shows no line.
  const names = new Map(staff.map((x) => [x.id, x.name]));
  const whoLine = (m: StaffMember) => {
    const parts: string[] = [];
    const addedBy = m.addedBy === null ? undefined : names.get(m.addedBy);
    if (addedBy !== undefined) parts.push(`الإضافة: ${addedBy}`);
    const deactivatedBy = m.deactivatedBy === null ? undefined : names.get(m.deactivatedBy);
    if (deactivatedBy !== undefined) parts.push(`الإيقاف: ${deactivatedBy}`);
    const line = parts.join(" · ");
    return line ? (
      <>
        <br />
        <span className="meta">{line}</span>
      </>
    ) : null;
  };

  return (
    <>
      <div className="toolbar" style={TOOLBAR}>
        {seats ? <span className="badge grey">{`المقاعد المستخدمة: ${seats.used} من ${seats.limit}`}</span> : null}
        <div className="spacer" style={{ flex: 1 }} />
        <ExportButton forbidden={MESSAGES.forbidden} generic={GENERIC} network={NETWORK} />
        <button className="btn btn-primary" onClick={openAdd}>
          <Icon name="plus" /> إضافة معالج
        </button>
      </div>
      {listError && (
        <p role="alert" style={ALERT}>
          {listError}
        </p>
      )}
      <div className="tbl" style={SCROLL}>
        <div className="tbl-row head" style={COLS}>
          <span>الاسم</span>
          <span>الجوال أو البريد</span>
          <span>الدور</span>
          <span>الحالة</span>
          <span />
        </div>
        {staff.map((m) => (
          <div className="tbl-row" style={COLS} key={m.id}>
            <span style={{ overflowWrap: "anywhere" }}>
              <span className="nm">{m.name}</span>
              {whoLine(m)}
            </span>
            <span className="meta" style={{ overflowWrap: "anywhere" }}>
              {m.phone !== null ? <span dir="ltr">{m.phone}</span> : null}
              {m.phone !== null && m.email !== null ? <br /> : null}
              {m.email !== null ? <span dir="ltr">{m.email}</span> : null}
            </span>
            <span className="meta">{m.role === "owner" ? "مالك" : "معالج"}</span>
            <span>
              <span className={`badge ${m.active ? "green" : "grey"}`}>{m.active ? "نشط" : "موقوف"}</span>
            </span>
            <span className="cell-actions">
              {m.role === "therapist" && m.active ? (
                <button className="btn btn-danger btn-sm" onClick={() => openConfirm(m)}>
                  إيقاف الحساب
                </button>
              ) : null}
              {m.role === "therapist" && !m.active ? (
                <button className="btn btn-ghost btn-sm" onClick={() => openReactivate(m)}>
                  إعادة التفعيل
                </button>
              ) : null}
            </span>
          </div>
        ))}
      </div>

      <Drawer title="إضافة معالج" open={adding} onClose={() => !busy && setAdding(false)}>
        <form onSubmit={add} noValidate>
          <div className="field">
            <label htmlFor="staff-name">الاسم</label>
            <input
              id="staff-name"
              type="text"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor="staff-identifier">رقم الجوال أو البريد الإلكتروني</label>
            <input
              id="staff-identifier"
              type="text"
              dir="ltr"
              autoComplete="off"
              value={form.identifier}
              onChange={(e) => setForm({ ...form, identifier: e.target.value })}
            />
          </div>
          <p className="sub">
            اكتب رقم الجوال مع رمز الدولة (يبدأ بـ <span dir="ltr">+966</span>) أو بريدك الإلكتروني.
          </p>
          {formError && (
            <p role="alert" style={ALERT}>
              {formError}
            </p>
          )}
          <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
            إضافة
          </button>
        </form>
      </Drawer>

      {confirmFor ? (
        <div className="modal-scrim" onClick={() => !busy && setConfirmFor(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>إيقاف الحساب</h3>
            <div className="consent-text">
              سيُسجَّل خروج {confirmFor.name} من كل الأجهزة ولن يستطيع الدخول حتى يُعاد تفعيل حسابه. تبقى جلساته وتقاريره كما هي.
            </div>
            {confirmError && (
              <p role="alert" style={ALERT}>
                {confirmError}
              </p>
            )}
            <div className="actions">
              <button className="btn btn-danger" onClick={deactivate} disabled={busy}>
                إيقاف الحساب
              </button>
              <button className="btn btn-ghost" onClick={() => setConfirmFor(null)} disabled={busy}>
                إلغاء
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {reactivateFor ? (
        <div className="modal-scrim" onClick={() => !busy && setReactivateFor(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>إعادة تفعيل الحساب</h3>
            <div className="consent-text">
              سيستطيع {reactivateFor.name} الدخول مرة أخرى برقمه أو بريده المسجّل، فتأكّد أنه ما زال له. تبقى جلساته وتقاريره السابقة مرتبطة بحسابه.
            </div>
            {confirmError && (
              <p role="alert" style={ALERT}>
                {confirmError}
              </p>
            )}
            <div className="actions">
              <button className="btn btn-primary" onClick={reactivate} disabled={busy}>
                إعادة التفعيل
              </button>
              <button className="btn btn-ghost" onClick={() => setReactivateFor(null)} disabled={busy}>
                إلغاء
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
