import type { Metadata } from "next"
import { type Locale, t } from "./i18n"

/**
 * Per-route `<head>` metadata: title, description, canonical, Open Graph and
 * the Twitter card, built from one call so no route can set half of them.
 *
 * ## The bug this exists to prevent (ENG-313)
 *
 * The root layout used to pin `alternates.canonical: "/"` and
 * `openGraph.url: "/"`. Next merges metadata per *key*, so every page that set
 * only `title` and `description` inherited both — and `/votes`, `/mps`,
 * `/about` and `/parties/spd` all shipped
 * `<link rel="canonical" href="https://www.bundestracker.de">`. That tells a
 * search engine each of those pages is a duplicate of the home page, and every
 * share card of a ballot or an MP linked to `/` under the title
 * "Bundestracker".
 *
 * ## ⚠ `openGraph` and `twitter` are replaced, not merged
 *
 * A page that sets `openGraph` at all drops *every* field the layout set there
 * — `siteName`, `locale`, and the share image from `app/opengraph-image.tsx`,
 * which Next attaches only to the segment that holds the file. So this builder
 * writes the whole object every time, image included, rather than trusting the
 * parent to fill the gaps it would silently lose.
 *
 * `path` is the route's own path — what goes into canonical, `og:url` and the
 * two `hreflang` alternates. One URL serves both languages (the locale is a
 * cookie, not a path segment), so both alternates name the same href. That is
 * still worth stating: it is a claim about the *page* — "this address serves
 * German and English" — rather than about the current reader.
 */

/** Where the site is served from, for resolving canonical, social-image and
 * sitemap URLs. Without it Next falls back to `localhost` in development and to
 * Vercel's env vars in production — fine there, silently wrong anywhere else. */
export function siteUrl(): string {
  return process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000"
}

/** BCP 47 → Open Graph locale. The two spellings are not interchangeable —
 * OG wants underscores (`de_DE`), hreflang wants hyphens (`de-DE`). */
export const OG_LOCALE = { de: "de_DE", en: "en_GB" } as const

/** The default share image — `app/opengraph-image.tsx`, served at this path.
 * Pinned here because a page's own `openGraph` would otherwise drop it. */
export const SHARE_IMAGE = { url: "/opengraph-image", width: 1200, height: 630 } as const

/** The `hreflang` pair for one path. */
export function languageAlternates(path: string) {
  return { "de-DE": path, "en-GB": path }
}

/** The fields every Open Graph block on the site carries, whatever the page. */
export function openGraphBase(locale: Locale) {
  return {
    type: "website" as const,
    siteName: t("app.name", locale),
    locale: OG_LOCALE[locale],
    alternateLocale: locale === "de" ? [OG_LOCALE.en] : [OG_LOCALE.de],
    images: [{ ...SHARE_IMAGE, alt: t("app.tagline", locale) }],
  }
}

export type PageMetadataInput = {
  /** The route's own path, query included when it names a different page
   * (`/mps/bt-1?wp=19`). Relative — `metadataBase` in the layout resolves it. */
  path: string
  /** The page's own title, without the site name: the layout's title template
   * adds that to `<title>`, and this builder adds it to the share card. */
  title: string
  description: string
  locale: Locale
}

/** The full metadata block for one route. */
export function pageMetadata({ path, title, description, locale }: PageMetadataInput): Metadata {
  const shareTitle = `${t("app.name", locale)} — ${title}`
  return {
    title,
    description,
    alternates: { canonical: path, languages: languageAlternates(path) },
    openGraph: { ...openGraphBase(locale), title: shareTitle, description, url: path },
    twitter: { card: "summary_large_image", title: shareTitle, description },
  }
}
