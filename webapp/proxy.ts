import type { NextRequest } from "next/server"
import { NextResponse } from "next/server"

/**
 * Next.js middleware (named `proxy` since Next 16). Pass-through by design.
 *
 * Bundestrack is a public data dashboard — every path is browsable signed out,
 * so there is nothing here to gate. (The one rewrite below is not a gate: it
 * turns a path Next cannot decode into a 404 instead of a 500 — see
 * `UNDECODABLE_PATH_TARGET`.) This is policy, not an omission: see
 * `lib/auth-routes.ts` for the route list, and add the check here if a
 * genuinely private route ever arrives.
 *
 * Even then this layer could not do the redirect alone. With cross-domain auth
 * (Convex backend, Vercel frontend), the session cookie lives on the Convex
 * site URL and is not readable from here. `components/providers/auth-guard.tsx`
 * performs the actual session check; middleware exists to let the request
 * through so the page can render and the guard can evaluate.
 */
export function proxy(request: NextRequest) {
  if (!isDecodablePath(request.nextUrl.pathname)) {
    return NextResponse.rewrite(new URL(UNDECODABLE_PATH_TARGET, request.url))
  }
  return NextResponse.next()
}

/**
 * Where a path that cannot be percent-decoded is sent: a path no route
 * matches, so the app-wide `app/not-found.tsx` renders it with a real 404.
 *
 * ## Why this is the one thing the proxy does
 *
 * Next decodes every dynamic segment (`[id]`, `[party]`, …) before any page
 * code runs, and a malformed escape — `/votes/%C3`, `/mps/a%FF`, a truncated
 * UTF-8 sequence — makes that decode throw. Next answers with a plaintext
 * `Internal Server Error` and status 500, on every dynamic route at once and
 * outside the reach of any page's `notFound()` (ENG-314, measured on a
 * production build). A static path with the same escape (`/about%C3`) already
 * 404s, because nothing decodes it. Such a path cannot name a record, so it is
 * a bad link, and this sends it to the same 404 a static miss gets.
 *
 * Exported so `proxy.test.ts` can pin that it really names no route.
 */
export const UNDECODABLE_PATH_TARGET = "/_not-found-undecodable-path"

/** Whether every percent-escape in `pathname` decodes. Exported for tests. */
export function isDecodablePath(pathname: string): boolean {
  try {
    decodeURIComponent(pathname)
    return true
  } catch {
    return false
  }
}

export const config = {
  matcher: [
    /*
     * Match all paths except:
     * - _next/static (static files)
     * - _next/image (image optimization)
     * - favicon.ico, sitemap.xml, robots.txt
     * - public files with extensions (.svg, .png, etc.)
     */
    "/((?!_next/static|_next/image|favicon\\.ico|sitemap\\.xml|robots\\.txt|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)",
  ],
}
