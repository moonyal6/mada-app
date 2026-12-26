"use client";

/** Thin client-side fetch helpers. Throws ApiError with the server's code. */

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) {
    super(`${status} ${code}`);
    this.status = status;
    this.code = code;
  }
}

async function parse<T>(res: Response): Promise<T> {
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    /* non-JSON error body */
  }
  if (!res.ok) {
    const code =
      (body as { error?: string } | null)?.error ?? `http_${res.status}`;
    throw new ApiError(res.status, code);
  }
  return body as T;
}

/*
 * A session that ends while a page is open (signed out elsewhere, expired,
 * deactivated) answers 401 {"error":"signed_out"}. The next call that sees it
 * sends the browser to /signin with a full page load, once per page, and its
 * promise never settles, so no page flashes an empty or error state first
 * (#68). Every other answer behaves as before.
 *
 * A recording that still has audio to upload holds the redirect: the queue
 * lives only in memory and a page load would delete it. While any hold is
 * active the answer is returned as is (apiGet/apiSend reject with ApiError);
 * the redirect runs when the last hold is released, unless a success in the
 * meantime showed the user signed in again.
 */

let holds = 0;
let pending = false;
let redirected = false;

function signInNow(): void {
  if (redirected) return;
  redirected = true;
  window.location.assign("/signin");
}

if (typeof window !== "undefined") {
  // A page restored from the back/forward cache keeps the once-flag from the
  // redirect it made before; without this reset it could never redirect again.
  window.addEventListener("pageshow", (e: PageTransitionEvent) => {
    if (e.persisted) redirected = false;
  });
}

/** True for a 401 whose JSON body says the session ended. Never consumes `res`. */
export async function isSignedOut(res: Response): Promise<boolean> {
  if (res.status !== 401) return false;
  try {
    const body = (await res.clone().json()) as { error?: unknown } | null;
    return body?.error === "signed_out";
  } catch {
    return false;
  }
}

/** Holds the /signin redirect until the returned release is called (once). */
export function holdSignInRedirect(): () => void {
  holds += 1;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    holds -= 1;
    if (holds === 0 && pending) signInNow();
  };
}

/** Forgets a held redirect: a later answer showed the user is signed in. */
export function clearPendingSignIn(): void {
  pending = false;
}

/** One request; a session-ended answer redirects (or is held), anything else is returned. */
export async function apiFetch(url: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(url, init);
  if (res.ok) {
    pending = false;
    return res;
  }
  if (await isSignedOut(res)) {
    if (holds > 0) {
      pending = true;
      return res;
    }
    signInNow();
    return new Promise<never>(() => {});
  }
  return res;
}

export async function apiGet<T>(url: string): Promise<T> {
  return parse<T>(await apiFetch(url, { cache: "no-store" }));
}

export async function apiSend<T>(
  url: string,
  method: "POST" | "PATCH" | "PUT" | "DELETE",
  body?: unknown,
): Promise<T> {
  return parse<T>(
    await apiFetch(url, {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  );
}
