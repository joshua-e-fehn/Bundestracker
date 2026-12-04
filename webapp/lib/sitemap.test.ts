import { describe, expect, test } from "bun:test"
import { buildSitemap, NOINDEX_PATHS, partyPaths, staticSitemapPaths } from "./sitemap"

const ORIGIN = "https://www.bundestracker.de"
const EMPTY = { mpIds: [], fraktionen: [], voteIds: [] }

describe("staticSitemapPaths", () => {
  test("lists home and the navigation's public pages", () => {
    const paths = staticSitemapPaths()
    expect(paths[0]).toBe("/")
    for (const path of ["/dashboard", "/mps", "/votes", "/parties", "/about", "/search"]) {
      expect(paths).toContain(path)
    }
  })

  test("never lists a page whose own metadata says noindex", () => {
    for (const path of NOINDEX_PATHS) expect(staticSitemapPaths()).not.toContain(path)
  })

  test("has no duplicates", () => {
    const paths = staticSitemapPaths()
    expect(new Set(paths).size).toBe(paths.length)
  })
})

describe("partyPaths", () => {
  test("one page per group present, folded through partyFor, unknown dropped", () => {
    // The WP21 spellings as getFractionSizes returns them from production.
    const fraktionen = ["CDU/CSU", "AfD", "SPD", "SPD", "BÜNDNIS 90/DIE GRÜNEN", "Die Linke"]
    expect(partyPaths([...fraktionen, "Fraktionslos", "Something new"])).toEqual([
      "/parties/cdu-csu",
      "/parties/spd",
      "/parties/gruene",
      "/parties/afd",
      "/parties/linke",
      "/parties/fraktionslos",
    ])
  })
})

describe("buildSitemap", () => {
  test("with Convex unreachable, it is the static routes and nothing else", () => {
    const urls = buildSitemap(ORIGIN, EMPTY).map((entry) => entry.url)
    expect(urls).toEqual(staticSitemapPaths().map((p) => (p === "/" ? ORIGIN : `${ORIGIN}${p}`)))
  })

  test("adds MPs, parties and votes as absolute URLs", () => {
    const urls = buildSitemap(`${ORIGIN}/`, {
      mpIds: ["bt-11005000"],
      fraktionen: ["SPD"],
      voteIds: ["kn747ebq8cphpxs70zm8zbz72h8k2cbj"],
    }).map((entry) => entry.url)
    expect(urls).toContain(`${ORIGIN}/mps/bt-11005000`)
    expect(urls).toContain(`${ORIGIN}/parties/spd`)
    expect(urls).toContain(`${ORIGIN}/votes/kn747ebq8cphpxs70zm8zbz72h8k2cbj`)
    expect(urls.every((url) => url.startsWith(`${ORIGIN}`) && !url.includes("//mps"))).toBe(true)
  })
})
