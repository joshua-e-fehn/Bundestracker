import type { MetadataRoute } from "next"
import { allNavItems } from "./navigation"
import { PARTY_KEYS, type PartyKey, partyFor } from "./parties"

/**
 * The pure half of `/sitemap.xml`: which paths it lists, given whatever the
 * backend could answer. app/sitemap.ts does the reads; this decides the URLs,
 * so the "Convex is down" path can be tested without a network.
 *
 * ## Static routes come from the navigation, not a second list
 *
 * `allNavItems()` (lib/navigation.ts) is already the site's one inventory of
 * browsable top-level pages, and a test there walks it against the filesystem.
 * A hand-written list here would be the second one, and the one that drifted.
 * `/` is added because the home page is not a nav entry (the brand mark links
 * it); anything the robots rules exclude is dropped, so the sitemap never lists
 * a page it also asks crawlers not to index.
 */

/** Paths the sitemap must not list, because their own metadata says `noindex`
 * (app/settings/page.tsx, app/sign-in/page.tsx). */
export const NOINDEX_PATHS = ["/settings", "/sign-in"] as const

/** Every indexable static path, home first. */
export function staticSitemapPaths(): string[] {
  const navPaths = allNavItems().map((item) => item.href)
  const excluded = new Set<string>(NOINDEX_PATHS)
  return [...new Set(["/", ...navPaths])].filter((path) => !excluded.has(path))
}

/** The party pages worth listing: one per key that some current Fraktion folds
 * to. `unknown` is a real key but not a group anyone would search for, and a
 * key no current MP folds to (FDP after 2025) renders an empty page. */
export function partyPaths(fraktionen: ReadonlyArray<string>): string[] {
  const present = new Set<PartyKey>(fraktionen.map((fraktion) => partyFor(fraktion).key))
  return PARTY_KEYS.filter((key) => key !== "unknown" && present.has(key)).map(
    (key) => `/parties/${key}`,
  )
}

/** What app/sitemap.ts managed to read. Each list is empty when its read
 * failed — the sitemap degrades to whatever is left, never to an error. */
export type SitemapData = {
  mpIds: ReadonlyArray<string>
  fraktionen: ReadonlyArray<string>
  voteIds: ReadonlyArray<string>
}

/** The full sitemap, as absolute URLs under `origin`. */
export function buildSitemap(origin: string, data: SitemapData): MetadataRoute.Sitemap {
  const base = origin.replace(/\/+$/, "")
  const paths = [
    ...staticSitemapPaths(),
    ...partyPaths(data.fraktionen),
    ...data.mpIds.map((id) => `/mps/${encodeURIComponent(id)}`),
    ...data.voteIds.map((id) => `/votes/${encodeURIComponent(id)}`),
  ]
  return [...new Set(paths)].map((path) => ({ url: `${base}${path === "/" ? "" : path}` }))
}
