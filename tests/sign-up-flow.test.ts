import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// T1–T3 of #273 (Sign-up screens): the client-safe module lib/signUpFlow.ts,
// written before the implementation, in a separate session, from the approved
// spec (v2). PR 273-0 ships them with no app code, so all three are red on
// main by design, until 273a merges: the module does not exist.
//
// It is imported by a computed path inside each test, so `tsc` doesn't resolve
// its exports (typecheck stays green on main) and each test fails on its own.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MODULE = path.join(ROOT, "lib", "signUpFlow.ts");

type Draft = { email: string; clinicName: string; ownerName: string };
type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Store = {
  read(): Draft;
  write(next: Draft): void;
  clear(): void;
  subscribe(listener: () => void): () => void;
};
type Flow = {
  EMPTY_DRAFT: Draft;
  parseDraft(raw: string | null): Draft;
  detailsError(d: Draft): "invalid_email" | "invalid_clinic_name" | "invalid_owner_name" | null;
  stepFor(hash: string, d: Draft): "details" | "code";
  signUpMessage(error: string | null): string;
  createDraftStore(storage: () => DraftStorage): Store;
};

const load = async () => (await import(/* @vite-ignore */ MODULE)) as Flow;

const EMPTY: Draft = { email: "", clinicName: "", ownerName: "" };
const VALID: Draft = { email: "owner@clinic.test", clinicName: "عيادة النور", ownerName: "ريم الدوسري" };
const KEY = "mada_signup";

function fakeStorage() {
  const items = new Map<string, string>();
  const storage: DraftStorage = {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, String(value)),
    removeItem: (key) => void items.delete(key),
  };
  return { items, storage };
}

describe("#273 lib/signUpFlow.ts (273-0)", () => {
  it("T1: a stored draft is read back defensively, the details are checked email first, and the code step needs both #code and valid details", async () => {
    const { EMPTY_DRAFT, parseDraft, detailsError, stepFor } = await load();

    expect(EMPTY_DRAFT).toStrictEqual(EMPTY);
    for (const raw of [null, "{not json", "", '["a@b.test","x","y"]', "null", "7", '"text"']) {
      expect(parseDraft(raw), `parseDraft(${JSON.stringify(raw)})`).toStrictEqual(EMPTY);
    }
    expect(parseDraft('{"email":"a@b.test","clinicName":5,"ownerName":["x"]}')).toStrictEqual({
      email: "a@b.test",
      clinicName: "",
      ownerName: "",
    });
    expect(parseDraft('{"email":null,"clinicName":{},"ownerName":true}')).toStrictEqual(EMPTY);
    expect(parseDraft(JSON.stringify({ ...VALID, code: "12345678" }))).toStrictEqual(VALID);

    expect(detailsError(EMPTY)).toBe("invalid_email");
    expect(detailsError({ ...VALID, email: "+966500000001" })).toBe("invalid_email");
    expect(detailsError({ email: VALID.email, clinicName: "", ownerName: "" })).toBe("invalid_clinic_name");
    expect(detailsError({ ...VALID, clinicName: "س".repeat(101) })).toBe("invalid_clinic_name");
    expect(detailsError({ ...VALID, ownerName: "   " })).toBe("invalid_owner_name");
    expect(detailsError({ ...VALID, ownerName: "س".repeat(101) })).toBe("invalid_owner_name");
    expect(detailsError(VALID)).toBeNull();

    expect(stepFor("#code", VALID)).toBe("code");
    expect(stepFor("#code", { ...VALID, ownerName: "" })).toBe("details");
    expect(stepFor("#code", EMPTY)).toBe("details");
    expect(stepFor("", VALID)).toBe("details");
  });

  it("T2: the draft store keeps exactly the three values, gives the same object until it changes, and lets no storage error out", async () => {
    const { createDraftStore } = await load();
    const { items, storage } = fakeStorage();

    const store = createDraftStore(() => storage);
    store.write({ ...VALID, code: "12345678" } as Draft);
    expect([...items.keys()]).toEqual([KEY]);
    expect(JSON.parse(items.get(KEY) as string)).toStrictEqual(VALID);

    const second = createDraftStore(() => storage);
    const read = second.read();
    expect(read).toStrictEqual(VALID);
    expect(second.read()).toBe(read);

    second.clear();
    expect(items.has(KEY)).toBe(false);
    expect(second.read()).toStrictEqual(EMPTY);

    const broken = () => {
      throw new Error("storage blocked");
    };
    const blocked: [string, () => DraftStorage][] = [
      ["a throwing storage getter", broken],
      ["throwing storage methods", () => ({ getItem: broken, setItem: broken, removeItem: broken })],
    ];
    for (const [label, get] of blocked) {
      const memory = createDraftStore(get);
      expect(memory.read(), label).toStrictEqual(EMPTY);
      expect(() => memory.write(VALID), label).not.toThrow();
      expect(memory.read(), label).toStrictEqual(VALID);
      expect(memory.read(), label).toBe(memory.read());
      expect(() => memory.clear(), label).not.toThrow();
      expect(memory.read(), label).toStrictEqual(EMPTY);
    }
  });

  it("T3: each error has its own Arabic text, anything else the general one, and a network failure its own", async () => {
    const { signUpMessage } = await load();
    const generic = "حدث خطأ. أعد المحاولة.";
    const table: [string | null, string][] = [
      ["invalid_email", "اكتب بريداً إلكترونياً صحيحاً. لا يمكن التسجيل برقم الجوال."],
      ["invalid_clinic_name", "اكتب اسم العيادة، على ألا يزيد على ١٠٠ حرف."],
      ["invalid_owner_name", "اكتب اسمك، على ألا يزيد على ١٠٠ حرف."],
      ["terms_not_accepted", "للمتابعة، وافق على شروط الاستخدام وسياسة الخصوصية."],
      ["invalid_code_format", "الرمز ٨ أرقام. تحقّق منه وأعد المحاولة."],
      [
        "invalid_code",
        "الرمز غير صحيح أو انتهت صلاحيته. تحقّق منه أو أرسل رمزاً جديداً. وإن كان لديك حساب بهذا البريد، فسجّل الدخول.",
      ],
      ["too_many_attempts", "محاولات خاطئة كثيرة. انتظر ربع ساعة، ثم أرسل رمزاً جديداً."],
      ["terms_outdated", "تغيّرت شروط الاستخدام أو سياسة الخصوصية. حدّث الصفحة، ثم اقرأهما ووافق عليهما."],
      ["too_many_requests", "طلبت رموزاً كثيرة. انتظر ربع ساعة ثم أعد المحاولة."],
      ["sender_unavailable", "تعذّر إرسال الرمز حالياً. حاول لاحقاً."],
      [null, "تعذّر الاتصال. تحقّق من الشبكة وأعد المحاولة."],
      ["wat", generic],
      ["http_500", generic],
    ];

    expect(table.map(([error]) => [error, signUpMessage(error)])).toEqual(table);
  });
});
