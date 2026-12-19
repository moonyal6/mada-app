"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { BrandMark } from "@/components/BrandMark";
import { Icon, type IconName } from "@/components/icons";
import { NavRefreshContext } from "./nav-refresh";
import { OwnerContext } from "./owner";
import { toAr } from "@/lib/arabic";
import { initialsOf } from "@/lib/therapist";
import { apiGet } from "@/lib/api";
import { BANNER, OWNER } from "@/lib/readOnly";
import { TRIAL_OWNER, trialText } from "@/lib/trial";
import { PAST_DUE_OWNER, SUBSCRIPTION_LINK, SUBSCRIPTION_PATH, pastDueText } from "@/lib/subscription";

type NavItem = { key: string; href: string; label: string; icon: IconName };

const NAV: NavItem[] = [
  { key: "dashboard", href: "/dashboard", label: "لوحة موجزة", icon: "dashboard" },
  { key: "appointments", href: "/appointments", label: "المواعيد والاستقبال", icon: "appointments" },
  { key: "patients", href: "/patients", label: "سجل المرضى", icon: "patients" },
  { key: "session", href: "/session", label: "الجلسة السريرية", icon: "session" },
  { key: "followup", href: "/followup", label: "المتابعة والالتزام", icon: "followup" },
  { key: "billing", href: "/billing", label: "الفوترة والمدفوعات", icon: "billing" },
  { key: "inventory", href: "/inventory", label: "المخزون", icon: "inventory" },
];

/** Shown to owners only, after inventory (#49). */
const STAFF_ITEM: NavItem = { key: "staff", href: "/staff", label: "فريق العيادة", icon: "shield" };

/** Shown to owners only, after the team item (#137). */
const SUBSCRIPTION_ITEM: NavItem = { key: "subscription", href: SUBSCRIPTION_PATH, label: "اشتراك العيادة", icon: "billing" };

const SUBTITLE: Record<string, string> = {
  dashboard: "نظرة سريعة على العيادة اليوم",
  appointments: "جدولة المواعيد والاستقبال",
  patients: "ملفات المرضى وتاريخهم",
  session: "التقييم والخطة والتقرير والنشرة",
  followup: "حالة المرضى والتزامهم بالتمارين",
  billing: "فواتير المرضى والمدفوعات",
  inventory: "أصناف العيادة وتنبيهات النقص",
  staff: "إضافة المعالجين وإيقاف حساباتهم",
  subscription: "الخطة والمقاعد وفواتير الاشتراك",
};

type Counts = { patients: number; apptsToday: number; lowStock: number };

export function ClinicShell({
  children,
  clinicName,
  staffName,
  isOwner,
  readOnly,
  trialDaysLeft,
  pastDueDaysLeft,
}: {
  children: ReactNode;
  /** The signed-in clinic's name, read from `clinics` by the server layout. */
  clinicName: string;
  /** The signed-in account's name, read from `staff` by the server layout on every load. */
  staffName: string;
  /** Whether the signed-in account owns the clinic, read by the server layout on every load. */
  isOwner: boolean;
  /** Whether the clinic's subscription is read-only (#131), read by the server layout on every load. */
  readOnly: boolean;
  /** Days left of the trial (#134), or null when the clinic isn't trialing. */
  trialDaysLeft: number | null;
  /** Days left of the past_due grace period (#140), or null when the clinic isn't past due. */
  pastDueDaysLeft: number | null;
}) {
  const pathname = usePathname();
  const [menuOpen, setMenuOpen] = useState(false);
  const [counts, setCounts] = useState<Counts | null>(null);

  const nav = isOwner ? [...NAV, STAFF_ITEM, SUBSCRIPTION_ITEM] : NAV;

  const moduleKey =
    nav.find((n) => pathname === n.href || pathname.startsWith(n.href + "/"))
      ?.key ?? "dashboard";
  const active = nav.find((n) => n.key === moduleKey)!;

  const refreshNav = useCallback(() => {
    apiGet<{ counts: Counts }>("/api/dashboard")
      .then((d) => setCounts(d.counts))
      .catch(() => {});
  }, []);

  useEffect(() => {
    refreshNav();
  }, [pathname, refreshNav]);

  const countFor = (key: string): string => {
    if (!counts) return "";
    if (key === "appointments" && counts.apptsToday > 0) return toAr(counts.apptsToday);
    if (key === "patients") return toAr(counts.patients);
    if (key === "inventory" && counts.lowStock > 0) return toAr(counts.lowStock);
    return "";
  };

  return (
    <NavRefreshContext.Provider value={refreshNav}>
      <OwnerContext.Provider value={isOwner}>
      <div className="app">
        <aside className={`side${menuOpen ? " show" : ""}`}>
          <div className="brand">
            <span className="mark">
              <BrandMark />
            </span>
            <div className="name">
              مدى <small>نظام إدارة العيادة</small>
            </div>
          </div>
          <nav className="nav">
            {nav.map((n) => {
              const count = countFor(n.key);
              return (
                <Link
                  key={n.key}
                  href={n.href}
                  className={`nav-item${n.key === moduleKey ? " on" : ""}`}
                  onClick={() => setMenuOpen(false)}
                >
                  <Icon name={n.icon} />
                  <span>{n.label}</span>
                  {count !== "" ? <span className="count">{count}</span> : null}
                </Link>
              );
            })}
          </nav>
          <div className="side-foot">
            <span className="av" style={{ flex: "0 0 auto" }}>
              {initialsOf(staffName)}
            </span>
            <div
              style={{
                flex: 1,
                minWidth: 0,
                lineHeight: 1.5,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {staffName}
              <br />
              <span style={{ fontSize: 11 }}>{clinicName}</span>
            </div>
            <Link
              href="/signout"
              className="btn btn-ghost btn-sm"
              style={{ flex: "0 0 auto" }}
              onClick={() => setMenuOpen(false)}
            >
              تسجيل الخروج
            </Link>
          </div>
        </aside>

        <div className="main">
          <header className="topbar">
            <button
              className="menu-btn"
              aria-label="القائمة"
              onClick={() => setMenuOpen((v) => !v)}
            >
              <Icon name="menu" size={18} />
            </button>
            <div>
              <h1>{active.label}</h1>
              <div className="sub">{SUBTITLE[active.key] ?? ""}</div>
            </div>
            <div className="spacer" />
            <span className="chip">نسخة تجريبية</span>
          </header>
          {readOnly ? (
            <div
              data-read-only-banner
              style={{
                background: "var(--gold-soft)",
                color: "var(--gold-ink)",
                border: "1px solid var(--gold-line)",
                borderRadius: "var(--radius-sm)",
                margin: "12px 24px 0",
                padding: "10px 14px",
                lineHeight: 1.7,
              }}
            >
              <p style={{ margin: 0 }}>{BANNER}</p>
              {isOwner ? (
                <p data-read-only-owner style={{ margin: "4px 0 0", fontWeight: 600 }}>
                  {OWNER}{" "}
                  <Link href={SUBSCRIPTION_PATH}>{SUBSCRIPTION_LINK}</Link>
                </p>
              ) : null}
            </div>
          ) : null}
          {trialDaysLeft !== null ? (
            <div
              data-trial-banner
              style={{
                background: "var(--gold-soft)",
                color: "var(--gold-ink)",
                border: "1px solid var(--gold-line)",
                borderRadius: "var(--radius-sm)",
                margin: "12px 24px 0",
                padding: "10px 14px",
                lineHeight: 1.7,
              }}
            >
              <p style={{ margin: 0 }}>{trialText(trialDaysLeft)}</p>
              {isOwner ? (
                <p data-trial-owner style={{ margin: "4px 0 0", fontWeight: 600 }}>
                  {TRIAL_OWNER}{" "}
                  <Link href={SUBSCRIPTION_PATH}>{SUBSCRIPTION_LINK}</Link>
                </p>
              ) : null}
            </div>
          ) : null}
          {pastDueDaysLeft !== null ? (
            <div
              data-past-due-banner
              style={{
                background: "var(--gold-soft)",
                color: "var(--gold-ink)",
                border: "1px solid var(--gold-line)",
                borderRadius: "var(--radius-sm)",
                margin: "12px 24px 0",
                padding: "10px 14px",
                lineHeight: 1.7,
              }}
            >
              <p style={{ margin: 0 }}>{pastDueText(pastDueDaysLeft)}</p>
              {isOwner ? (
                <p data-past-due-owner style={{ margin: "4px 0 0", fontWeight: 600 }}>
                  {PAST_DUE_OWNER}{" "}
                  <Link href={SUBSCRIPTION_PATH}>{SUBSCRIPTION_LINK}</Link>
                </p>
              ) : null}
            </div>
          ) : null}
          <div className="view">{children}</div>
        </div>
      </div>
      {menuOpen ? (
        <div className="scrim show" onClick={() => setMenuOpen(false)} />
      ) : null}
      </OwnerContext.Provider>
    </NavRefreshContext.Provider>
  );
}
