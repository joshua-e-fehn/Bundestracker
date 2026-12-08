import { describe, expect, test } from "bun:test"
import { getRankings } from "./activityScores"
import { handlerOf, recordingCtx } from "./lib/readRecorder.testing"
import { getMetricRankings, getNormalisedRankings } from "./rankings"

/**
 * The bottom of the activity board names only members with a full data basis
 * (ENG-318): a mandate covering the whole scoring window and a resolved DIP
 * person identity. See `hasFullDataBasis` in lib/tenure.ts.
 *
 * The fixture is the prod WP21 bottom five as of 2026-12-04 plus enough
 * full-term members to fill a page. The recorder returns rows in fixture order
 * and ignores `.order()`, so the scores are listed ascending — the order the
 * index would hand an ascending read.
 */

const OPEN = { start: "2025-03-25", end: null }

function mp(id: string, datesInOffice: { start: string; end: string | null }, dip: string | null) {
  return {
    _id: `mp-${id}`,
    internalId: id,
    wahlperiode: 21,
    name: id,
    fraktion: "SPD",
    party: "SPD",
    federalState: "BE",
    birthDate: "1970-01-01",
    electionMethod: "Landesliste",
    datesInOffice,
    dipPersonId: dip,
  }
}

const breakdown = { raw: 0, weight: 1, weighted: 0 }
/** A finalised percentile score: the boards that rank by `totalScore` read
 * only these (`hasComputedScore`). */
function computed(totalScore: number) {
  return {
    areas: [{ area: "speaking", weight: 1, percentile: totalScore, raw: 0 }],
    initiatives: null,
    office: null,
    inReference: true,
    rank: 1,
    rankedCount: 12,
    provisional: false,
  }
}
function score(id: string, totalScore: number) {
  return {
    _id: `score-${id}`,
    mpInternalId: id,
    wahlperiode: 21,
    month: null,
    totalScore,
    motionCount: 0,
    speechCount: 0,
    speechWordCount: 0,
    questionCount: 0,
    reportCount: 0,
    voteParticipationRate: 0,
    committeeCount: 0,
    billSponsorshipCount: 0,
    areaScores: computed(totalScore),
    scoreBreakdown: {
      motions: breakdown,
      speeches: breakdown,
      questions: breakdown,
      reports: breakdown,
      voteParticipation: breakdown,
      committees: breakdown,
      billSponsorships: breakdown,
    },
  }
}

const mps = [
  mp("trabert", OPEN, null),
  mp("otte", { start: "2025-03-25", end: "2025-06-05" }, "8226"),
  mp("knodel", OPEN, null),
  mp("muetzenich", OPEN, null),
  mp("foullong", { start: "2025-03-25", end: "2025-07-31" }, "7898"),
  mp("mandrella", { start: "2026-03-30", end: null }, "8227"),
  mp("rouenhoff", OPEN, "8146"),
  mp("launert", OPEN, "8147"),
  mp("scholz", OPEN, "986"),
  mp("englhardt", OPEN, "7272"),
  mp("kloeckner", OPEN, "224"),
  mp("wulf", OPEN, "8151"),
]
const scores = [
  score("trabert", 0),
  score("otte", 20.52),
  score("knodel", 29.08),
  score("muetzenich", 68.67),
  score("foullong", 80),
  score("mandrella", 81),
  score("rouenhoff", 83.47),
  score("launert", 93.17),
  score("scholz", 97.71),
  score("englhardt", 100.84),
  score("kloeckner", 100.88),
  score("wulf", 101.48),
]

type RankingArgs = {
  wahlperiode: number
  month: string | null
  limit?: number
  direction?: "asc" | "desc"
  requireFullDataBasis?: boolean
}
const rankings = handlerOf<RankingArgs, Array<{ mpInternalId: string; rank: number }>>(getRankings)

describe("getRankings' bottom board", () => {
  test("names only full-term members with a DIP identity", async () => {
    const { ctx } = recordingCtx({ mps, activityScores: scores, dissentTallies: [] })
    const rows = await rankings(ctx, {
      wahlperiode: 21,
      month: null,
      limit: 5,
      direction: "asc",
      requireFullDataBasis: true,
    })
    expect(rows.map((row) => row.mpInternalId)).toEqual([
      "rouenhoff",
      "launert",
      "scholz",
      "englhardt",
      "kloeckner",
    ])
    expect(rows.map((row) => row.rank)).toEqual([1, 2, 3, 4, 5])
  })

  test("without the flag the board is unchanged — the pipeline scripts count with it", async () => {
    const { ctx } = recordingCtx({ mps, activityScores: scores, dissentTallies: [] })
    const rows = await rankings(ctx, { wahlperiode: 21, month: null, limit: 5, direction: "asc" })
    expect(rows.map((row) => row.mpInternalId)).toEqual([
      "trabert",
      "otte",
      "knodel",
      "muetzenich",
      "foullong",
    ])
  })

  test("reads one roster range and stops walking scores once the page is full", async () => {
    const { ctx, cost } = recordingCtx({ mps, activityScores: scores, dissentTallies: [] })
    await rankings(ctx, {
      wahlperiode: 21,
      month: null,
      limit: 5,
      direction: "asc",
      requireFullDataBasis: true,
    })
    const rosterReads = cost.reads.filter(
      (read) => read.table === "mps" && read.index === "by_wahlperiode_and_fraktion",
    )
    expect(rosterReads).toHaveLength(1)
    const scoreReads = cost.reads.filter((read) => read.table === "activityScores")
    expect(scoreReads).toHaveLength(1)
    // Six passed over, five kept — not the twelfth row.
    expect(scoreReads[0].returned).toBe(11)
  })
})

type MetricArgs = {
  wahlperiode: number
  month: string | null
  metric: "totalScore"
  direction?: "asc" | "desc"
}
type BoardResult = {
  rows: Array<{ mpInternalId: string }>
  total: number
  withheld: number
  departed: number
}

describe("/rankings' ascending reads", () => {
  test("the totals board withholds late joiners and unresolved members, and says how many", async () => {
    const { ctx } = recordingCtx({ mps, activityScores: scores })
    const handler = handlerOf<MetricArgs, BoardResult>(getMetricRankings)
    const result = await handler(ctx, {
      wahlperiode: 21,
      month: null,
      metric: "totalScore",
      direction: "asc",
    })
    expect(result.rows[0].mpInternalId).toBe("rouenhoff")
    // Otte and Foullong left a running period, so they are not compared at
    // all (`rankedMandates`) and are counted as departed, not withheld. The
    // four withheld are Trabert, Knodel and Mützenich (no DIP identity) and
    // Mandrella (sworn in late).
    expect(result.departed).toBe(2)
    expect(result.withheld).toBe(4)
    expect(result.total).toBe(6)
  })

  test("descending, every sitting member stays", async () => {
    const { ctx } = recordingCtx({ mps, activityScores: scores })
    const handler = handlerOf<MetricArgs, BoardResult>(getMetricRankings)
    const result = await handler(ctx, {
      wahlperiode: 21,
      month: null,
      metric: "totalScore",
      direction: "desc",
    })
    expect(result.withheld).toBe(0)
    expect(result.departed).toBe(2)
    expect(result.total).toBe(10)
  })

  test("the per-month board keeps late joiners — every area is a per-month rate — but not unresolved or departed ones", async () => {
    const { ctx } = recordingCtx({ mps, activityScores: scores })
    const handler = handlerOf<Omit<MetricArgs, "metric">, BoardResult>(getNormalisedRankings)
    const result = await handler(ctx, { wahlperiode: 21, month: null, direction: "asc" })
    const ids = result.rows.map((row) => row.mpInternalId)
    expect(ids).toContain("mandrella")
    // Departed from a running period: off every board, this one included, so
    // that all boards compare one population.
    expect(ids).not.toContain("otte")
    expect(ids).not.toContain("foullong")
    expect(result.departed).toBe(2)
    expect(ids).not.toContain("trabert")
    expect(ids).not.toContain("knodel")
    expect(ids).not.toContain("muetzenich")
    expect(result.withheld).toBe(3)
  })
})

describe("office holders and the Präsidium (ENG-369)", () => {
  // Klöckner presides; Scholz holds a government office. Both are scored
  // against the backbench reference like everyone else and badged.
  const withOffices = scores.map((row) =>
    row.mpInternalId === "kloeckner" || row.mpInternalId === "scholz"
      ? {
          ...row,
          totalScore: 1,
          areaScores: {
            areas: [],
            initiatives: null,
            office: row.mpInternalId === "scholz" ? "government" : "praesidium",
            inReference: false,
            rank: null,
            rankedCount: 10,
            provisional: false,
          },
        }
      : row,
  )

  test("never reach the bottom of the metric board, and are counted as withheld", async () => {
    const { ctx } = recordingCtx({ mps, activityScores: withOffices })
    const handler = handlerOf<MetricArgs, BoardResult>(getMetricRankings)
    const bottom = await handler(ctx, {
      wahlperiode: 21,
      month: null,
      metric: "totalScore",
      direction: "asc",
    })
    const ids = bottom.rows.map((row) => row.mpInternalId)
    expect(ids).not.toContain("scholz")
    expect(ids).not.toContain("kloeckner")
  })

  test("stay on the top end, where their badge is shown", async () => {
    const { ctx } = recordingCtx({ mps, activityScores: withOffices })
    const handler = handlerOf<MetricArgs, BoardResult>(getMetricRankings)
    const top = await handler(ctx, { wahlperiode: 21, month: null, metric: "totalScore" })
    expect(top.rows.map((row) => row.mpInternalId)).toContain("scholz")
  })

  test("never reach the home page's least-active cards", async () => {
    const { ctx } = recordingCtx({ mps, activityScores: withOffices, dissentTallies: [] })
    const rows = await rankings(ctx, {
      wahlperiode: 21,
      month: null,
      limit: 10,
      direction: "asc",
      requireFullDataBasis: true,
    })
    const ids = rows.map((row) => row.mpInternalId)
    expect(ids).not.toContain("scholz")
    expect(ids).not.toContain("kloeckner")
  })
})
