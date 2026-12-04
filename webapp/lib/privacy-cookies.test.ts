import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { JWT_COOKIE_NAME } from "@convex-dev/better-auth/plugins"
import { createCookieGetter, getCookies } from "better-auth/cookies"
import { createAuthOptions } from "../convex/betterAuth/auth"
import { dictionaries, LOCALE_COOKIE, LOCALE_COOKIE_MAX_AGE, LOCALES } from "./i18n"
import { SIDEBAR_COOKIE, SIDEBAR_COOKIE_MAX_AGE } from "./sidebar-state"

/**
 * The cookie list on /about, pinned to the code that sets each cookie.
 *
 * ## The bug (ENG-315)
 *
 * `about.privacy.cookies.body` said "Ohne Konto setzt die Seite kein Cookie" /
 * "Without an account the site sets no cookie" while the language toggle
 * (components/providers/locale-provider.tsx, `LOCALE_COOKIE`) and the sidebar
 * toggle (components/providers/sidebar-provider.tsx, `SIDEBAR_COOKIE`) each
 * wrote one. A privacy statement that undercounts is worse than none.
 *
 * ## What is pinned
 *
 * Every name the copy states is computed here from the thing that produces it —
 * our constants for the two preference cookies, and Better Auth's own cookie
 * getter run against our real auth options for the sign-in cookies — and must
 * appear verbatim in both locales. A rename, a `cookiePrefix`, or a new
 * `document.cookie` writer fails this file until the sentence is corrected.
 *
 * Same spirit as lib/feedback-boundaries.test.ts: where the promise is about
 * the source rather than a return value, assert on the source.
 */

const COPY_KEY = "about.privacy.cookies.body"

/** Production serves over https, so Better Auth prefixes every cookie with
 * `__Secure-` (better-auth/dist/cookies/index.mjs, `createCookieGetter`).
 * Measured against www.bundestracker.de on 2026-12-04:
 * `set-cookie: __Secure-better-auth.convex_jwt=; Max-Age=0; …`. */
const authOptions = { ...createAuthOptions({} as never), baseURL: "https://www.bundestracker.de" }
const authCookies = getCookies(authOptions)
const createAuthCookie = createCookieGetter(authOptions)

const ONE_YEAR = 60 * 60 * 24 * 365

/**
 * Every cookie the site can set, with the lifetime the copy states for it.
 * `lifetime` is the phrase per locale; `seconds` is what the code says.
 */
const COOKIES = [
  {
    name: LOCALE_COOKIE,
    seconds: LOCALE_COOKIE_MAX_AGE,
    expected: ONE_YEAR,
    lifetime: { de: "1 Jahr", en: "1 year" },
  },
  {
    name: SIDEBAR_COOKIE,
    seconds: SIDEBAR_COOKIE_MAX_AGE,
    expected: ONE_YEAR,
    lifetime: { de: "1 Jahr", en: "1 year" },
  },
  {
    // The OAuth state cookie. With a database configured Better Auth uses the
    // "database" state strategy, which writes the signed `state` cookie with a
    // hard-coded 300 s maxAge (better-auth/dist/state.mjs) — not exposed, so
    // the 5 minutes is pinned by the copy check alone.
    name: createAuthCookie("state").name,
    seconds: 300,
    expected: 300,
    lifetime: { de: "5 Minuten", en: "5 minutes" },
  },
  {
    name: authCookies.sessionToken.name,
    seconds: authCookies.sessionToken.attributes.maxAge,
    expected: 60 * 60 * 24 * 7,
    lifetime: { de: "7 Tage", en: "7 days" },
  },
  {
    // The Convex plugin's default JWT lifetime is 15 minutes
    // (@convex-dev/better-auth/dist/plugins/convex/index.js,
    // `jwtExpirationSeconds`); asserted below that we do not override it.
    name: createAuthCookie(JWT_COOKIE_NAME).name,
    seconds: 60 * 15,
    expected: 60 * 15,
    lifetime: { de: "15 Minuten", en: "15 minutes" },
  },
] as const

describe("the /about cookie list matches the cookies the code sets", () => {
  test("names are what the copy expects them to be", () => {
    // Guards the computed names themselves, so a library upgrade that changes
    // a prefix shows up as a diff here rather than as a silent copy rewrite.
    expect(COOKIES.map((cookie) => cookie.name)).toEqual([
      "bundestrack.locale",
      "bt_sidebar",
      "__Secure-better-auth.state",
      "__Secure-better-auth.session_token",
      "__Secure-better-auth.convex_jwt",
    ])
  })

  test("every cookie is named, with its lifetime, in both languages", () => {
    for (const locale of LOCALES) {
      const text = dictionaries[locale][COPY_KEY]
      for (const cookie of COOKIES) {
        expect({ locale, cookie: cookie.name, named: text.includes(cookie.name) }).toEqual({
          locale,
          cookie: cookie.name,
          named: true,
        })
        expect({
          locale,
          cookie: cookie.name,
          lifetime: text.includes(cookie.lifetime[locale]),
        }).toEqual({
          locale,
          cookie: cookie.name,
          lifetime: true,
        })
      }
    }
  })

  test("the stated lifetimes are the ones the code uses", () => {
    for (const cookie of COOKIES)
      expect({ name: cookie.name, seconds: cookie.seconds }).toEqual({
        name: cookie.name,
        seconds: cookie.expected,
      })
  })

  test("no auth option silently changes a cookie the copy describes", () => {
    // Each of these would change a name or lifetime above without touching
    // the code the test reads: cookie prefix/renames, session length, the
    // session-data cookie cache (a sixth cookie), or the JWT expiry.
    const options = createAuthOptions({} as never) as Record<string, unknown>
    expect(options.advanced).toBeUndefined()
    expect(options.session).toBeUndefined()
    expect(options.account).toBeUndefined()
    expect(
      readFileSync(new URL("../convex/betterAuth/auth.ts", import.meta.url), "utf8"),
    ).toContain("plugins: [convex({ authConfig })]")
  })

  test("the old 'no cookie without an account' claim cannot come back", () => {
    expect(dictionaries.de[COPY_KEY]).not.toMatch(/Ohne Konto setzt die Seite kein Cookie/i)
    expect(dictionaries.en[COPY_KEY]).not.toMatch(/Without an account the site sets no cookie/i)
  })
})

/**
 * The completeness half: no first-party code writes a cookie other than the two
 * preference cookies above. Better Auth's cookies are set by the library on
 * the /api/auth/* hop and covered by the options check.
 */
describe("only the known writers set cookies", () => {
  const root = new URL("../", import.meta.url)

  function sourceFiles(dir: string): string[] {
    const out: string[] = []
    for (const entry of readdirSync(new URL(dir, root))) {
      const rel = `${dir}/${entry}`
      if (statSync(new URL(rel, root)).isDirectory()) {
        if (entry === "_generated" || entry === "node_modules") continue
        out.push(...sourceFiles(rel))
      } else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
        out.push(rel)
      }
    }
    return out
  }

  // `document.cookie =` (client) and `cookies().set(` / `.set("…", …)` on a
  // Next cookie store or `Set-Cookie` header (server). Comments stripped so
  // prose about cookies does not count.
  const WRITER = /document\.cookie\s*=|cookieStore\.set\(|cookies\(\)\)?\.set\(|["']set-cookie["']/i

  test("document.cookie is assigned only with the two preference constants", () => {
    const writers: string[] = []
    for (const dir of ["app", "components", "lib", "convex"]) {
      for (const file of sourceFiles(dir)) {
        const code = readFileSync(new URL(file, root), "utf8")
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/^\s*\/\/.*$/gm, "")
        if (WRITER.test(code)) writers.push(file)
      }
    }
    expect(writers.sort()).toEqual([
      "components/providers/locale-provider.tsx",
      "components/providers/sidebar-provider.tsx",
    ])
  })
})
