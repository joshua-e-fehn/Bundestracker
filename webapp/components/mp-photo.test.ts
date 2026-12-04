import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { MPPhoto, MPPhotoCredit } from "@/components/mp-photo"
import { LocaleProvider } from "@/components/providers/locale-provider"

/**
 * No MP portrait is rendered without its photographer credit.
 *
 * A filesystem check rather than a render test, in the same spirit as
 * lib/auth-routes.test.ts reading `app/` — the failure this guards against is
 * *a new component forgetting*, and no test of the components that exist today
 * can catch that. `MPPhoto` makes `credit` a required prop, so a caller cannot
 * omit it; this covers the other route, where someone reaches past `MPPhoto`
 * for a bare `<AvatarImage>` because it is two lines shorter.
 *
 * That is not hypothetical: it is exactly what four components did.
 * `rankings-table`, `party-members`, `activity-feed-item` and `mp-card` each
 * built their own Avatar, so the credit landed nowhere on the rankings, the
 * party pages, the feed or the home page — while `convex/schema.ts:207` states
 * that displaying it is the **licence condition** on these photographs, and the
 * pipeline honours that on the way in by dropping any portrait that arrives
 * without one.
 *
 * `components/sidebar-account.tsx` is the one legitimate exception: that avatar
 * is the signed-in reader's own OAuth picture from Google, not a Bundestag
 * portrait, and it carries no such condition. It was `components/user-menu.tsx`
 * until the account moved from the header to the foot of the sidebar; the
 * exemption moved with it rather than being added beside it, because there is
 * still exactly one avatar on this site that is not an MP.
 */

const COMPONENTS_DIR = join(import.meta.dir)

/** The reader's own OAuth avatar — not an MP portrait. See the header. */
const ALLOWED = new Set(["sidebar-account.tsx", "mp-photo.tsx"])

function componentFiles(): string[] {
  return readdirSync(COMPONENTS_DIR)
    .filter((name) => name.endsWith(".tsx"))
    .filter((name) => !ALLOWED.has(name))
}

describe("MP portraits carry their credit", () => {
  test("no component renders AvatarImage directly", () => {
    const offenders = componentFiles().filter((name) =>
      readFileSync(join(COMPONENTS_DIR, name), "utf8").includes("<AvatarImage"),
    )

    // Named in the failure rather than a bare count: the fix is to route that
    // component through `MPPhoto`, and knowing which one it is is the whole
    // value of the message.
    expect(offenders).toEqual([])
  })

  test("every MPPhoto call site passes a credit", () => {
    // `credit` is a required prop, so `tsc` already enforces this — but it
    // enforces it as a type error in a file someone may be tempted to silence
    // with `credit={null}`. Spelling the expectation out here states *why* the
    // prop is required, which a type signature cannot.
    const missing: string[] = []
    for (const name of componentFiles()) {
      const source = readFileSync(join(COMPONENTS_DIR, name), "utf8")
      // `[^>]*` over a newline-joined copy rather than the `s` flag, which
      // tsconfig's target predates. The call sites span several lines, so the
      // newlines have to go before the tag can be matched as one thing.
      const flattened = source.replace(/\s+/g, " ")
      for (const match of flattened.matchAll(/<MPPhoto\b[^>]*\/>/g)) {
        if (!match[0].includes("credit=")) missing.push(name)
      }
    }
    expect(missing).toEqual([])
  })
})

/**
 * What a reader actually gets, rendered (ENG-317). Server-rendered, so every
 * portrait is in its first state: initials, with the image arriving only after
 * the client loader has fetched it. That is also the state a reader is left in
 * when bundestag.de will not serve the photo, which is the case worth pinning.
 */
describe("MPPhoto and MPPhotoCredit render", () => {
  const PHOTO = "https://www.bundestag.de/resource/image/1/3x4/340/454/x/y/muster.jpg"

  function render(element: React.ReactElement, locale: "de" | "en" = "de"): string {
    return renderToStaticMarkup(
      createElement(
        LocaleProvider,
        { initialLocale: locale, children: null } as Parameters<typeof LocaleProvider>[0],
        element,
      ),
    )
  }

  test("initials are the first paint, with no image request in the HTML", () => {
    const html = render(
      createElement(MPPhoto, {
        name: "Dr. Muster Beispiel",
        photoUrl: PHOTO,
        credit: "DBT/ Inga Haar",
      }),
    )
    expect(html).toContain(">MB<")
    expect(html).not.toContain("<img")
    expect(html).toContain('data-portrait="idle"')
  })

  test("a portrait without a credit is never shown, and says nothing about one", () => {
    const html = render(
      createElement(MPPhoto, { name: "Muster Beispiel", photoUrl: PHOTO, credit: null }),
    )
    expect(html).toContain(">MB<")
    expect(html).not.toContain("Foto:")
  })

  test("a credit naming the Bundestag is printed as recorded", () => {
    const html = render(createElement(MPPhotoCredit, { photoUrl: PHOTO, credit: "DBT/ Inga Haar" }))
    expect(html).toContain("Foto: DBT/ Inga Haar<")
  })

  test("a credit that does not name it gets the Bundestag as source, in both languages", () => {
    const props = { photoUrl: PHOTO, credit: "Photothek Media Lab" }
    expect(render(createElement(MPPhotoCredit, props), "de")).toContain(
      "Foto: Photothek Media Lab / Deutscher Bundestag",
    )
    expect(render(createElement(MPPhotoCredit, props), "en")).toContain(
      "Photo: Photothek Media Lab / German Bundestag",
    )
  })

  test("no credit line without a photo or without a credit", () => {
    expect(render(createElement(MPPhotoCredit, { photoUrl: null, credit: "DBT" }))).toBe("")
    expect(render(createElement(MPPhotoCredit, { photoUrl: PHOTO, credit: "  " }))).toBe("")
  })

  test("the avatar announces the credit to screen readers unless a caption already does", () => {
    const props = { name: "Muster Beispiel", photoUrl: PHOTO, credit: "Photothek Media Lab" }
    expect(render(createElement(MPPhoto, props))).toContain(
      '<span class="sr-only">Foto: Photothek Media Lab / Deutscher Bundestag</span>',
    )
    expect(render(createElement(MPPhoto, { ...props, creditShownSeparately: true }))).not.toContain(
      "sr-only",
    )
  })
})
