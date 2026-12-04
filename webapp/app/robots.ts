import type { MetadataRoute } from "next"
import { siteUrl } from "@/lib/page-metadata"

/**
 * `/robots.txt` — everything is public (AGENTS.md: no route is gated), so the
 * only exclusion is the API. The sitemap URL is absolute, as the spec requires.
 *
 * ⚠ `/settings` and `/sign-in` are deliberately *not* disallowed here even
 * though they are `noindex`: a crawler that may not fetch a page never reads
 * its `noindex`, and can still index the bare URL from inbound links. They are
 * kept out of the sitemap instead (`NOINDEX_PATHS` in lib/sitemap.ts).
 */
export default function robots(): MetadataRoute.Robots {
  const origin = siteUrl().replace(/\/+$/, "")
  return {
    rules: { userAgent: "*", allow: "/", disallow: "/api/" },
    sitemap: `${origin}/sitemap.xml`,
  }
}
