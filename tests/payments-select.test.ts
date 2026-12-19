import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

// T12 of #135 (payment provider interface and a fake provider), written
// before the implementation, in a separate session, from the approved spec
// (v2). PR 135-0 ships it with no lib/server/payments/, so it is red on main
// by design, until 135a merges: the dynamic import of the index rejects. No
// database and no server.
//
// #138 (PR 138b-0, tests only): T12 of #138. The index gains the runtime
// exports `paymentsEnabled` and `paymentSimulator`, and keeps the fake on
// globalThis so every route bundle shares one instance. The #135 test below
// now lists four exports, and a second test covers the new ones. Both are red
// on main by design, until 138b merges: the first sees two exports, not four;
// the second calls `paymentsEnabled`, which isn't there. The last check of the
// second (a reloaded module serves the same provider) is the one a
// module-level instance fails.
//
// The module is imported by a computed path, so `tsc` doesn't resolve it and
// typecheck stays green on main. `server-only` is mocked (D14). The two
// environment variables are saved and restored around every test, and the
// module registry is reset between cases, so each case sees a fresh module.

vi.mock("server-only", () => ({}));

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const INDEX = path.join(ROOT, "lib", "server", "payments", "index.ts");

type Provider = Record<string, unknown>;
type Payments = {
  checkPaymentsConfig: () => void;
  paymentProvider: () => Provider;
  paymentsEnabled: () => boolean;
  paymentSimulator: () => Provider | null;
};

async function load(): Promise<Payments> {
  return (await import(/* @vite-ignore */ INDEX)) as Payments;
}

const KEYS = ["MADA_PAYMENTS", "RAILWAY_ENVIRONMENT_NAME"] as const;
const saved: Record<string, string | undefined> = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  // #138: the fake lives on globalThis; each test starts without one.
  for (const k of Object.keys(globalThis)) if (k.startsWith("__madaPayments")) delete (globalThis as Record<string, unknown>)[k];
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

/** Sets the two variables; `undefined` removes one. */
function setEnv(payments: string | undefined, environment: string | undefined) {
  if (payments === undefined) delete process.env.MADA_PAYMENTS;
  else process.env.MADA_PAYMENTS = payments;
  if (environment === undefined) delete process.env.RAILWAY_ENVIRONMENT_NAME;
  else process.env.RAILWAY_ENVIRONMENT_NAME = environment;
}

/** The message of the Error `fn` throws; fails the test when it doesn't throw. */
function thrown(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  throw new Error("expected a throw, got none");
}

const NO_PROVIDER = "no payment provider: MADA_PAYMENTS is not set";
const UNKNOWN = "payment provider refused: MADA_PAYMENTS names no known provider (known: fake)";
const refused = (environment: string) =>
  `payment provider "fake" refused: RAILWAY_ENVIRONMENT_NAME is "${environment}" (allowed: empty or "staging")`;

const METHODS = ["startHostedPayment", "readHostedPayment", "charge", "refund", "verifyWebhook", "completeHostedPayment"];

describe("choosing the payment provider (#135)", () => {
  it("T12: empty means no provider, fake runs only under an empty or staging environment name, anything else refuses and prints nothing of the value, and a refusal is not remembered", async () => {
    vi.resetModules();
    expect(Object.keys(await load()).sort(), "the runtime exports").toEqual(["checkPaymentsConfig", "paymentProvider", "paymentSimulator", "paymentsEnabled"]); // #138: two more

    // Unset, empty or blank: no provider, and the server may start in any environment.
    for (const value of [undefined, "", "  "]) {
      for (const environment of ["production", ""]) {
        vi.resetModules();
        const m = await load();
        setEnv(value, environment);
        const label = `MADA_PAYMENTS ${JSON.stringify(value)} under ${JSON.stringify(environment)}`;
        expect(() => m.checkPaymentsConfig(), label).not.toThrow();
        expect(thrown(() => m.paymentProvider()), label).toBe(NO_PROVIDER);
      }
    }

    // The fake, in any case and with spaces, under an empty or staging name.
    for (const value of ["fake", " Fake ", "FAKE"]) {
      for (const environment of ["", "staging", " Staging "]) {
        vi.resetModules();
        const m = await load();
        setEnv(value, environment);
        const label = `MADA_PAYMENTS ${JSON.stringify(value)} under ${JSON.stringify(environment)}`;
        expect(() => m.checkPaymentsConfig(), label).not.toThrow();
        const provider = m.paymentProvider();
        expect(m.paymentProvider(), `${label}: one instance`).toBe(provider);
        for (const name of METHODS) expect(typeof provider[name], `${label}: ${name}`).toBe("function");
      }
    }

    // The fake under any other name: both functions refuse, with the normalised name.
    const environments: [string, string][] = [
      ["production", "production"],
      [" Production ", "production"],
      ["prod", "prod"],
      ["preview", "preview"],
    ];
    for (const [environment, normalised] of environments) {
      vi.resetModules();
      const m = await load();
      setEnv("fake", environment);
      const label = `fake under ${JSON.stringify(environment)}`;
      expect(thrown(() => m.checkPaymentsConfig()), label).toBe(refused(normalised));
      expect(thrown(() => m.paymentProvider()), label).toBe(refused(normalised));
    }

    // An unknown value: refused, and the message names neither value.
    for (const value of ["moyasar", "sk_live_abc"]) {
      vi.resetModules();
      const m = await load();
      setEnv(value, "");
      for (const message of [thrown(() => m.checkPaymentsConfig()), thrown(() => m.paymentProvider())]) {
        expect(message, `MADA_PAYMENTS ${value}`).toBe(UNKNOWN);
        expect(message).not.toContain(value);
      }
    }

    // A refusal is not remembered: fix the environment and the next call succeeds.
    vi.resetModules();
    const m = await load();
    setEnv("fake", "production");
    expect(thrown(() => m.paymentProvider())).toBe(refused("production"));
    expect(thrown(() => m.checkPaymentsConfig())).toBe(refused("production"));
    setEnv("fake", "staging");
    expect(() => m.checkPaymentsConfig()).not.toThrow();
    const provider = m.paymentProvider();
    expect(typeof provider.charge).toBe("function");
    setEnv("fake", "production");
    expect(thrown(() => m.paymentProvider()), "a provider already made is not served under production").toBe(refused("production"));
  });

  it("T12 of #138: paymentsEnabled and paymentSimulator follow the same configuration check, the simulator is the provider itself, and the fake survives a module reload", async () => {
    // No provider: false and null, and no throw, in any environment.
    for (const value of [undefined, "", "  "]) {
      for (const environment of ["production", ""]) {
        vi.resetModules();
        const m = await load();
        setEnv(value, environment);
        const label = `MADA_PAYMENTS ${JSON.stringify(value)} under ${JSON.stringify(environment)}`;
        expect(m.paymentsEnabled(), label).toBe(false);
        expect(m.paymentSimulator(), label).toBeNull();
      }
    }

    // The fake: enabled, and the simulator is the one provider object.
    for (const environment of ["", "staging"]) {
      vi.resetModules();
      const m = await load();
      setEnv("fake", environment);
      const label = `fake under ${JSON.stringify(environment)}`;
      expect(m.paymentsEnabled(), label).toBe(true);
      const simulator = m.paymentSimulator();
      expect(simulator, `${label}: a simulator`).not.toBeNull();
      expect(simulator, `${label}: the same object as paymentProvider()`).toBe(m.paymentProvider());
      expect(typeof simulator?.completeHostedPayment, `${label}: completeHostedPayment`).toBe("function");
      expect(typeof simulator?.takeWebhooks, `${label}: takeWebhooks`).toBe("function");
    }

    // A refused environment: both throw the refusal, and an unknown value both throw its message.
    vi.resetModules();
    const refusedModule = await load();
    setEnv("fake", "production");
    expect(thrown(() => refusedModule.paymentsEnabled()), "paymentsEnabled under production").toBe(refused("production"));
    expect(thrown(() => refusedModule.paymentSimulator()), "paymentSimulator under production").toBe(refused("production"));
    setEnv("moyasar", "");
    expect(thrown(() => refusedModule.paymentsEnabled()), "paymentsEnabled, unknown value").toBe(UNKNOWN);
    expect(thrown(() => refusedModule.paymentSimulator()), "paymentSimulator, unknown value").toBe(UNKNOWN);

    // Every route is its own bundle: a reloaded module must serve the same fake.
    vi.resetModules();
    const first = await load();
    setEnv("fake", "");
    const provider = first.paymentProvider();
    vi.resetModules();
    const second = await load();
    expect(second, "the module was reloaded").not.toBe(first);
    expect(second.paymentProvider(), "the reloaded module's provider is the same object").toBe(provider);
    expect(second.paymentSimulator(), "and so is its simulator").toBe(provider);
  });
});
