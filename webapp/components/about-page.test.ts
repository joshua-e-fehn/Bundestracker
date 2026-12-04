import { describe, expect, test } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { AboutPage } from "@/components/about-page"
import { LocaleProvider } from "@/components/providers/locale-provider"
import { dictionaries, LOCALES, type Locale } from "@/lib/i18n"

/**
 * The "Data coverage & limitations" section (ENG-311), rendered in both
 * languages. Its contents-list entry, its anchor and the profile notice's link
 * target are three spellings of one id, and only a render ties them together.
 */

/** Text as React writes it into markup. */
function escaped(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;")
}

function render(locale: Locale): string {
  return renderToStaticMarkup(
    createElement(
      LocaleProvider,
      { initialLocale: locale, children: null } as Parameters<typeof LocaleProvider>[0],
      createElement(AboutPage),
    ),
  )
}

describe("the matching section on /about", () => {
  for (const locale of LOCALES) {
    const html = render(locale)
    const t = dictionaries[locale]

    test(`${locale}: renders under the anchor the profile notice links to`, () => {
      expect(html).toContain('id="matching"')
      expect(html).toContain('href="#matching"')
      expect(html).toContain(escaped(t["about.matching.title"]))
    })

    test(`${locale}: states the unmatched rule and the referral limit`, () => {
      expect(html).toContain(escaped(t["about.matching.unmatched"]))
      expect(html).toContain(escaped(t["referrals.caveat"]))
    })

    test(`${locale}: names every join`, () => {
      for (const key of [
        "about.matching.dip.how",
        "about.matching.speeches.how",
        "about.matching.votes.how",
        "about.matching.committees.how",
      ] as const) {
        expect(html).toContain(escaped(t[key]))
      }
    })
  }
})
