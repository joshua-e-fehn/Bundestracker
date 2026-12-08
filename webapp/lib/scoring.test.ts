import { describe, expect, test } from "bun:test"
import {
  bucketFor,
  countsBreakdown,
  DEFAULT_WEIGHTS,
  DIP_PERSON_COMPONENTS,
  dipIdentityGap,
  isLegacyWeights,
  resolveWeights,
  SCORE_AREAS,
  SCORE_COMPONENTS,
  type ScoreInputs,
} from "./scoring"

/**
 * Tests for the scoring formula.
 *
 * lib/scoring.ts is the one piece of real logic shared across the Convex/browser
 * boundary — the cron scores with it and a signed-in user re-weights their own
 * view with it — so an error here is wrong on both sides at once and looks like
 * bad data rather than a bug.
 *
 * The bucketing tests double as the guard on the finding in §3.5 of
 * docs/api-research.md: `aktivitaetsart` is an open string, so an unknown value
 * must be *counted* as `other` and never silently scored at zero.
 */

const NO_ACTIVITY: ScoreInputs = {
  motions: 0,
  speeches: 0,
  questions: 0,
  reports: 0,
  voteParticipation: 0,
  committees: 0,
  billSponsorships: 0,
}

describe("bucketFor", () => {
  test("routes the activity kinds observed in the research", () => {
    // The values sampled in §3.5 and §5.2, which are the ones the pipeline is
    // certain to meet on day one.
    expect(bucketFor("Kleine Anfrage")).toBe("questions")
    expect(bucketFor("Große Anfrage")).toBe("questions")
    expect(bucketFor("Rede")).toBe("speeches")
    expect(bucketFor("Gesetzentwurf")).toBe("billSponsorships")
    expect(bucketFor("Bericht")).toBe("reports")
  })

  test("a Zwischenfrage is a speech, not a written question", () => {
    // It contains "anfrage" as a substring but is a spoken intervention during
    // someone else's speech — §5.2 counts the intervener's own words, and
    // protocol 21/90 has seven of them. Bucketing it with the written Anfragen
    // would credit an interjection as a parliamentary question.
    expect(bucketFor("Zwischenfrage")).toBe("speeches")
    expect(bucketFor("Kurzintervention")).toBe("speeches")
  })

  test("matches on substrings, so qualified kinds bucket with their base", () => {
    // "Rede (zu Protokoll gegeben)" is a real §5.2 value: a written speech
    // submitted for the record. It is still a speech.
    expect(bucketFor("Rede (zu Protokoll gegeben)")).toBe("speeches")
    // The literal DIP actually returns, per api-research.md §5.1. `bucketFor`
    // substring-matches on "erklärung", so the previous, wrong `§ 31 GO BT`
    // literal happened to bucket correctly — but the test asserted on a
    // string the API has never emitted.
    expect(bucketFor("Schriftliche Erklärung gem. § 31 Geschäftsordnung BT")).toBe("speeches")
  })

  test("is case-insensitive", () => {
    expect(bucketFor("REDE")).toBe("speeches")
    expect(bucketFor("kleine anfrage")).toBe("questions")
  })

  test("routes an unknown kind to `other` rather than dropping it", () => {
    // The §3.5 guarantee. The observed values are a sample of 80 537 records,
    // so unknown kinds are expected — they must land somewhere countable, or a
    // whole class of parliamentary work vanishes from every score with no error.
    expect(bucketFor("Eine völlig neue Aktivitätsart")).toBe("other")
    expect(bucketFor("")).toBe("other")
  })
})

describe("countsBreakdown", () => {
  test("keeps every count as measured, including the zeroes, and weights none", () => {
    // Since ENG-368 the counts are displayed, not weighted: the score is the
    // area percentiles. Every component is still retained.
    const breakdown = countsBreakdown({ ...NO_ACTIVITY, motions: 2, speeches: 1500 })
    expect(Object.keys(breakdown).sort()).toEqual([...SCORE_COMPONENTS].sort())
    expect(breakdown.motions).toEqual({ raw: 2, weight: 0, weighted: 0 })
    expect(breakdown.speeches.raw).toBe(1500)
    expect(breakdown.questions.raw).toBe(0)
  })
})

describe("default area weights", () => {
  test("are the published 35 / 40 / 20 / 5 and sum to 100", () => {
    expect(DEFAULT_WEIGHTS).toEqual({ speaking: 35, committee: 40, initiatives: 20, voting: 5 })
    expect(SCORE_AREAS.reduce((sum, area) => sum + DEFAULT_WEIGHTS[area], 0)).toBe(100)
  })
})

describe("resolveWeights", () => {
  test("null and undefined mean the defaults", () => {
    expect(resolveWeights(null)).toEqual(DEFAULT_WEIGHTS)
    expect(resolveWeights(undefined)).toEqual(DEFAULT_WEIGHTS)
  })

  test("a partial override leaves the rest at their defaults", () => {
    const resolved = resolveWeights({ speaking: 50 })
    expect(resolved.speaking).toBe(50)
    expect(resolved.committee).toBe(DEFAULT_WEIGHTS.committee)
  })

  test("a document saved before ENG-368 resolves to the defaults", () => {
    // The old seven-component weights name no area: they are conversion
    // factors between counts, with no meaningful mapping onto area weights.
    const legacy = {
      motions: 5,
      speeches: 0.01,
      questions: 3,
      reports: 4,
      voteParticipation: 100,
      committees: 2,
      billSponsorships: 5,
    }
    expect(isLegacyWeights(legacy)).toBe(true)
    expect(resolveWeights(legacy)).toEqual(DEFAULT_WEIGHTS)
    expect(isLegacyWeights(DEFAULT_WEIGHTS)).toBe(false)
    expect(isLegacyWeights(null)).toBe(false)
  })

  test("rejects NaN and Infinity, and clamps negatives to zero", () => {
    // A non-finite weight makes every total NaN, which sorts unpredictably.
    expect(resolveWeights({ speaking: Number.NaN }).speaking).toBe(DEFAULT_WEIGHTS.speaking)
    expect(resolveWeights({ voting: Number.POSITIVE_INFINITY }).voting).toBe(DEFAULT_WEIGHTS.voting)
    expect(resolveWeights({ voting: -5 }).voting).toBe(0)
  })

  test("a zero weight is honoured, not treated as absent", () => {
    expect(resolveWeights({ voting: 0 }).voting).toBe(0)
  })
})

describe("dipIdentityGap", () => {
  const empty = countsBreakdown(NO_ACTIVITY)

  test("a linked DIP id never raises the notice, even with nothing attached", () => {
    // A linked member with no motions has measurably filed none.
    expect(dipIdentityGap("1013", empty)).toBe(false)
  })

  test("no id and no DIP record attached is the gap", () => {
    expect(dipIdentityGap(null, empty)).toBe(true)
    // A row that predates the column reads the same as an explicit null.
    expect(dipIdentityGap(undefined, empty)).toBe(true)
  })

  test("no id but DIP records attached is not a gap", () => {
    // The closed-period case measured in production: the id was blanked by a
    // later roster re-post, but the records were attached while it was set.
    for (const component of DIP_PERSON_COMPONENTS) {
      const breakdown = countsBreakdown({ ...NO_ACTIVITY, [component]: 1 })
      expect(dipIdentityGap(null, breakdown)).toBe(false)
    }
  })

  test("speeches and votes do not count as DIP evidence", () => {
    // They join on the Stammdaten id and the printed name, so an unlinked
    // member can have both and still be missing every DIP record.
    const breakdown = countsBreakdown({
      ...NO_ACTIVITY,
      speeches: 5000,
      voteParticipation: 0.9,
      committees: 2,
    })
    expect(dipIdentityGap(null, breakdown)).toBe(true)
  })

  test("names only DIP-sourced components", () => {
    for (const component of DIP_PERSON_COMPONENTS) {
      expect(SCORE_COMPONENTS).toContain(component)
    }
    expect(DIP_PERSON_COMPONENTS).not.toContain("speeches")
    expect(DIP_PERSON_COMPONENTS).not.toContain("voteParticipation")
    expect(DIP_PERSON_COMPONENTS).not.toContain("committees")
  })
})
