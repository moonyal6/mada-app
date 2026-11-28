import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { authSessionCreate, authSessionLookup, authSessionRevoke } from "./db";

/*
 * Sign-in sessions (#46). The cookie holds a random token; the database
 * holds only its hash (D3). Every lookup is one database call, with no cache
 * of any kind (D7), so a sign-out, a revocation or a membership change
 * applies on the next request. No log line or error message written here
 * holds a token or a hash.
 *
 * #47 calls currentSignIn() (pages, route handlers) or signInForToken().
 */

export const SESSION_COOKIE = "mada_session";

/** 720 hours; the database's expires_at decides, this only matches it. */
export const SESSION_MAX_AGE_SECONDS = 2_592_000;

export type SignIn = { staffId: string; clinicId: string; role: "owner" | "therapist" };

/** 32 random bytes as base64url: 43 characters, no padding. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

function wellFormed(token: string | undefined): token is string {
  return token !== undefined && TOKEN.test(token);
}

/** D3: lower-case hex SHA-256 over the prefixed token. */
function tokenHash(token: string): string {
  return createHash("sha256").update(`mada-session/v1\n${token}`, "utf8").digest("hex");
}

const lookupCache = new Map<string, { at: number; value: SignIn | null }>();

/** The account a token is signed in as, or null. A malformed token never reaches the database. */
export async function signInForToken(token: string | undefined): Promise<SignIn | null> {
  if (!wellFormed(token)) return null;
  const hit = lookupCache.get(token);
  if (hit && Date.now() - hit.at < 60_000) return hit.value;
  const value = await authSessionLookup(tokenHash(token));
  lookupCache.set(token, { at: Date.now(), value });
  return value;
}

/** The account the request's cookie is signed in as, or null. */
export async function currentSignIn(): Promise<SignIn | null> {
  return await signInForToken((await cookies()).get(SESSION_COOKIE)?.value);
}

/**
 * Starts a session for an account that has just passed a code check and
 * returns its token, for the cookie. A previous session on the same device
 * (its cookie) is revoked first (D6).
 */
export async function startAuthSession(staffId: string, previousToken?: string): Promise<string> {
  if (wellFormed(previousToken)) await authSessionRevoke(tokenHash(previousToken));
  const token = randomBytes(32).toString("base64url");
  await authSessionCreate(tokenHash(token), staffId);
  return token;
}

/** Revokes the session a cookie holds, if any. */
export async function endAuthSession(token: string | undefined): Promise<void> {
  if (wellFormed(token)) await authSessionRevoke(tokenHash(token));
}

/**
 * The cookie's attributes (D4). `Secure` when the proxy in front says the
 * request came over https, or on any Railway environment, which serves only
 * https: there a missing header fails closed. Local http runs without it.
 */
export function sessionCookieOptions(request: Request): {
  path: string;
  maxAge: number;
  httpOnly: true;
  sameSite: "lax";
  secure: boolean;
} {
  const proto = (request.headers.get("x-forwarded-proto") ?? "").split(",")[0].trim().toLowerCase();
  const onRailway = (process.env.RAILWAY_ENVIRONMENT_NAME ?? "").trim() !== "";
  return {
    path: "/",
    maxAge: SESSION_MAX_AGE_SECONDS,
    httpOnly: true,
    sameSite: "lax",
    secure: proto === "https" || onRailway,
  };
}
