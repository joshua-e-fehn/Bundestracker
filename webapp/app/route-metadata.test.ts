import { afterEach, describe, expect, mock, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import type { Metadata } from "next"
import { LOCALE_COOKIE } from "@/lib/i18n"

/**
 * Every route states its own canonical, `og:url` and share card (ENG-313).
 *
 * The regression: the root layout set `alternates.canonical: "/"` and
 * `openGraph.url: "/"`, every page inherited both, and production served
 * `/votes`, `/mps`, `/about` and `/parties/spd` with a canonical pointing at
 * the home page and a share card titled "Bundestracker" linking to `/`.
 *
 * These call the real `generateMetadata` exports rather than scanning source,
 * with the two server boundaries they cross mocked: `next/headers` (the
 * locale, same shape as lib/i18n-server.test.ts) and `convex/nextjs` (the
 * entity reads on the detail pages).
 */

let cookieLocale: string | undefined
const fetched: Array<{ args: unknown }> = []
let fetchResult: unknown = null

mock.module("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === LOCALE_COOKIE && cookieLocale !== undefined ? { value: cookieLocale } : undefined,
  }),
  headers: async () => ({ get: () => null }),
}))

// `mock.module` is process-wide in bun:test, so the replacement keeps every
// real export (other suites import `preloadQuery` from here) and overrides only
// the one read these pages make.
const realConvexNext = await import("convex/nextjs")
mock.module("convex/nextjs", () => ({
  ...realConvexNext,
  fetchQuery: async (_query: unknown, args: unknown) => {
    fetched.push({ args })
    return fetchResult
  },
}))

afterEach(() => {
  cookieLocale = undefined
  fetched.length = 0
  fetchResult = null
})

const params = <T>(value: T) => ({ params: Promise.resolve(value) })

/** The fields a share card and a search result read, flattened. */
function head(metadata: Metadata) {
  const og = metadata.openGraph as Record<string, unknown> | undefined
  return {
    title: metadata.title,
    canonical: metadata.alternates?.canonical,
    ogUrl: og?.url,
    ogTitle: og?.title,
    hasImage: Array.isArray(og?.images) && og.images.length > 0,
  }
}

describe("static routes", () => {
  test("/about names itself, not the home page", async () => {
    const { generateMetadata } = await import("./about/page")
    expect(head(await generateMetadata())).toEqual({
      title: "Methodik",
      canonical: "/about",
      ogUrl: "/about",
      ogTitle: "Bundestracker — Methodik",
      hasImage: true,
    })
  })

  test("/votes follows the reader's language", async () => {
    cookieLocale = "en"
    const { generateMetadata } = await import("./votes/page")
    const metadata = await generateMetadata()
    expect(head(metadata)).toMatchObject({
      title: "Recorded votes",
      canonical: "/votes",
      ogUrl: "/votes",
      ogTitle: "Bundestracker — Recorded votes",
    })
    expect((metadata.openGraph as { locale?: string }).locale).toBe("en_GB")
  })

  test("/ is the one route whose canonical is the root", async () => {
    const { generateMetadata } = await import("./page")
    const metadata = await generateMetadata()
    expect(metadata.alternates?.canonical).toBe("/")
    expect(metadata.title).toEqual({
      absolute: "Bundestracker — Objektiver Aktivitäts-Tracker für den Deutschen Bundestag",
    })
  })
})

describe("dynamic routes carry the entity", () => {
  test("/parties/spd names the group", async () => {
    const { generateMetadata } = await import("./parties/[party]/page")
    expect(head(await generateMetadata(params({ party: "spd" })))).toEqual({
      title: "Abgeordnete der Fraktion SPD",
      canonical: "/parties/spd",
      ogUrl: "/parties/spd",
      ogTitle: "Bundestracker — Abgeordnete der Fraktion SPD",
      hasImage: true,
    })
  })

  test("/mps/[id] carries name and party; ?wp= stays only for a past mandate", async () => {
    const { generateMetadata } = await import("./mps/[id]/page")
    fetchResult = { name: "Sanae Abdi", fraktion: "SPD", constituency: "Köln I" }
    const current = await generateMetadata({
      ...params({ id: "bt-11005000" }),
      searchParams: Promise.resolve({}),
    })
    expect(head(current)).toEqual({
      title: "Sanae Abdi (SPD)",
      canonical: "/mps/bt-11005000",
      ogUrl: "/mps/bt-11005000",
      ogTitle: "Bundestracker — Sanae Abdi (SPD)",
      hasImage: true,
    })
    expect(current.description).toContain("Köln I")

    const past = await generateMetadata({
      ...params({ id: "bt-11005000" }),
      searchParams: Promise.resolve({ wp: "19" }),
    })
    expect(past.alternates?.canonical).toBe("/mps/bt-11005000?wp=19")
    expect(fetched.at(-1)?.args).toEqual({ internalId: "bt-11005000", wahlperiode: 19 })
  })

  test("/votes/[id] carries the ballot title and its tally", async () => {
    const { generateMetadata } = await import("./votes/[id]/page")
    const id = "kn747ebq8cphpxs70zm8zbz72h8k2cbj"
    fetchResult = {
      sheet: {
        id,
        title: "Haushaltsgesetz 2027",
        date: "2026-11-27",
        sitzungnr: 113,
        yesCount: 316,
        noCount: 260,
        abstainCount: 0,
      },
    }
    cookieLocale = "en"
    const metadata = await generateMetadata(params({ id }))
    expect(head(metadata)).toMatchObject({
      title: "Haushaltsgesetz 2027",
      canonical: `/votes/${id}`,
      ogUrl: `/votes/${id}`,
    })
    expect(metadata.description).toBe(
      "Recorded vote of 27 November 2026 (sitting 113): 316 yes, 260 no, 0 abstentions — with how each member voted.",
    )
  })

  test("an unknown entity gets no canonical", async () => {
    const { generateMetadata } = await import("./mps/[id]/page")
    fetchResult = null
    const metadata = await generateMetadata({
      ...params({ id: "nobody" }),
      searchParams: Promise.resolve({}),
    })
    expect(metadata.alternates).toBeUndefined()
  })
})

describe("no route inherits the home page's address", () => {
  const APP_DIR = import.meta.dir
  const strip = (source: string) =>
    source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1")

  test("the layout sets no canonical and no og:url", () => {
    // The original bug, pinned at its source: anything set here is inherited by
    // every route that does not override the key.
    const layout = strip(readFileSync(join(APP_DIR, "layout.tsx"), "utf8"))
    expect(layout).not.toMatch(/canonical\s*:/)
    expect(layout).not.toMatch(/\burl\s*:/)
  })

  function pages(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      if (entry.name.startsWith(".") || entry.name === "node_modules") return []
      const full = join(dir, entry.name)
      if (entry.isDirectory()) return pages(full)
      return entry.name === "page.tsx" ? [full] : []
    })
  }

  test.each(pages(APP_DIR).map((path) => [relative(APP_DIR, path), path]))(
    "%s builds its metadata with pageMetadata",
    (_relative, path) => {
      // A page that sets only `title` silently inherits the layout's Open Graph
      // block — site title, no per-route URL. `pageMetadata` is what writes all
      // of them together.
      const source = strip(readFileSync(path, "utf8"))
      expect({ path: _relative, uses: /\bpageMetadata\(/.test(source) }).toEqual({
        path: _relative,
        uses: true,
      })
    },
  )
})
