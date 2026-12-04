import { fetchQuery } from "convex/nextjs"
import type { MetadataRoute } from "next"
import { unstable_rethrow } from "next/navigation"
import { api } from "@/convex/_generated/api"
import { siteUrl } from "@/lib/page-metadata"
import { CURRENT_WAHLPERIODE } from "@/lib/period"
import { buildSitemap } from "@/lib/sitemap"

/**
 * `/sitemap.xml` — the static routes, plus the current period's MPs, parties
 * and recorded votes from the existing public Convex queries.
 *
 * ## It never fails
 *
 * Each read is caught on its own and degrades to an empty list, so a Convex
 * outage — or a build against the placeholder deployment that
 * scripts/build-env-defaults.sh supplies in CI — yields the static routes
 * rather than a failed build or a 500. A sitemap missing its dynamic half is
 * a crawl delayed by a day; a sitemap that errors is no sitemap at all.
 *
 * Rendered per request: `fetchQuery` pins `cache: "no-store"`, so the route is
 * dynamic and a `revalidate` export would be inert. Two whole-period reads
 * (~1.4 MB for the roster) per fetch is fine at the rate crawlers ask for a
 * sitemap; if that changes, a slim `internalId`-only roster query is the fix.
 *
 * ## Why these queries
 *
 * `getMPs` returns the WP21 roster (635 mandate rows, under its 700 cap), and
 * its `fraktion` column is what the party list is folded from — no third read.
 * `getVoteSheetsPage` is the only public ballot list that is not capped at 50;
 * it reads the whole period and slices, so asking for its 700-row maximum
 * returns every WP21 sheet (96 today; the period will not reach 700).
 */

async function safely<T>(label: string, read: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await read()
  } catch (error) {
    // Next signals "this route is dynamic" by throwing; that is not an outage
    // and must not be swallowed into an empty list.
    unstable_rethrow(error)
    console.warn(`sitemap: ${label} unavailable, listing static routes only`, error)
    return fallback
  }
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const [mps, votes] = await Promise.all([
    safely(
      "getMPs",
      () => fetchQuery(api.mps.getMPs, { wahlperiode: CURRENT_WAHLPERIODE, limit: 700 }),
      [],
    ),
    safely(
      "getVoteSheetsPage",
      async () =>
        (
          await fetchQuery(api.votes.getVoteSheetsPage, {
            wahlperiode: CURRENT_WAHLPERIODE,
            limit: 700,
          })
        ).rows,
      [],
    ),
  ])
  return buildSitemap(siteUrl(), {
    mpIds: mps.map((mp) => mp.internalId),
    fraktionen: mps.map((mp) => mp.fraktion),
    voteIds: votes.map((sheet) => sheet.id),
  })
}
