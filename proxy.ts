import { NextResponse, type NextRequest } from "next/server";

/*
 * The origin rule (#46, D8), for every state-changing /api request: one that
 * says it comes from another origin is refused with 403 before any route
 * runs. Pure: no database, no log line.
 *
 * Refused when either:
 *  - an Origin header is present and is "null", doesn't parse as a URL, or
 *    its host (with port) is neither the Host header nor any entry of
 *    X-Forwarded-Host. The comparison is exact equality;
 *  - a Sec-Fetch-Site header is present and is neither same-origin nor none.
 *
 * A request with neither header passes: browsers send at least one on every
 * cross-origin POST, and server-side clients (the tests, verify/) send
 * neither. GET, HEAD and OPTIONS always pass.
 */

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function crossOrigin(): Response {
  return Response.json({ error: "cross_origin" }, { status: 403 });
}

function allowedHosts(request: NextRequest): Set<string> {
  const hosts = new Set<string>();
  const host = request.headers.get("host");
  if (host) hosts.add(host.trim().toLowerCase());
  for (const entry of (request.headers.get("x-forwarded-host") ?? "").split(",")) {
    const h = entry.trim().toLowerCase();
    if (h) hosts.add(h);
  }
  return hosts;
}

export function proxy(request: NextRequest) {
  if (request.nextUrl.pathname === "/dashboard" && !request.cookies.get("mada_session")) {
    return NextResponse.redirect(new URL("/signin", request.url));
  }
  if (SAFE_METHODS.has(request.method.toUpperCase())) return NextResponse.next();

  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") return crossOrigin();

  const origin = request.headers.get("origin");
  if (origin === null) return NextResponse.next();
  let originHost: string;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return crossOrigin();
  }
  if (!originHost || !allowedHosts(request).has(originHost)) return crossOrigin();
  return NextResponse.next();
}

export const config = {
  matcher: ["/api/:path*", "/dashboard"],
};
