import { describe, expect, test } from "bun:test"
import { getRankings } from "./activityScores"
import { handlerOf, recordingCtx } from "./lib/readRecorder.testing"
import { getPartyComparison, getPartyMembers } from "./parties"
import {
  getCrossPartyRankings,
  getMetricRankings,
  getNormalisedRankings,
  getRisingRankings,
} from "./rankings"

/**
 * Members who left during a running period are not compared with the sitting
 * chamber — `rankedMandates` in lib/tenure.ts.
 *
 * Before this rule prod WP21 ranked Henning Otte, whose 2.4-month mandate ended
 * when he became Wehrbeauftragter, 634th of 635 by total score, with Baerbock
 * (629), Foullong (631) and Habeck (628) beside him: totals that stopped
 * accumulating on the day each left, read as inactivity. The fixture is that
 * shape, scaled down: a running period with two departures and one successor,
 * and a closed period in which every mandate carries an end.
 */

function mp(
  id: string,
  wahlperiode: number,
  fraktion: string,
  datesInOffice: { start: string; end: string | null },
) {
  return {
    _id: `mp-${wahlperiode}-${id}`,
    internalId: id,
    wahlperiode,
    name: id,
    nachname: id,
    vorname: id,
    fraktion,
    party: fraktion,
    federalState: "BE",
    birthDate: "1970-01-01",
    electionMethod: "Landesliste",
    constituency: null,
    datesInOffice,
    dipPersonId: `dip-${id}`,
  }
}

const breakdown = { raw: 0, weight: 1, weighted: 0 }
function score(id: string, wahlperiode: number, totalScore: number, month: string | null = null) {
  return {
    _id: `score-${wahlperiode}-${id}-${month}`,
    mpInternalId: id,
    wahlperiode,
    month,
    totalScore,
    motionCount: 0,
    speechCount: 0,
    speechWordCount: 0,
    questionCount: 0,
    reportCount: 0,
    voteParticipationRate: 0,
    committeeCount: 0,
    billSponsorshipCount: 0,
    scoreBreakdown: {
      motions: breakdown,
      speeches: breakdown,
      questions: breakdown,
      reports: breakdown,
      voteParticipation: breakdown,
      committees: breakdown,
      billSponsorships: breakdown,
    },
    // Finalised on the percentile scale (ENG-368), which the rising board
    // requires of both months before it differences them.
    areaScores: {
      areas: [{ area: "speaking", weight: 1, percentile: totalScore, raw: 0 }],
      initiatives: null,
      office: null,
      inReference: true,
      rank: 1,
      rankedCount: 1,
      provisional: false,
    },
  }
}

// --- a running period: WP21's shape -----------------------------------------

const OPEN = { start: "2025-03-25", end: null }
const running = [
  mp("merz", 21, "CDU/CSU", OPEN),
  mp("spahn", 21, "CDU/CSU", OPEN),
  mp("otte", 21, "CDU/CSU", { start: "2025-03-25", end: "2025-06-05" }),
  mp("successor", 21, "CDU/CSU", { start: "2025-06-06", end: null }),
  mp("dröge", 21, "BÜNDNIS 90/DIE GRÜNEN", OPEN),
  mp("baerbock", 21, "BÜNDNIS 90/DIE GRÜNEN", { start: "2025-03-25", end: "2025-06-30" }),
]
const runningScores = [
  score("merz", 21, 100),
  score("spahn", 21, 80),
  score("otte", 21, 5),
  score("successor", 21, 60),
  score("dröge", 21, 90),
  score("baerbock", 21, 10),
  // Monthly rows for the rising board.
  score("merz", 21, 10, "2026-10"),
  score("merz", 21, 30, "2026-11"),
  score("otte", 21, 0, "2026-10"),
  score("otte", 21, 50, "2026-11"),
]
const runningTallies = [
  { _id: "t-merz", mpInternalId: "merz", wahlperiode: 21, dissents: 1, ballotsCast: 10 },
  { _id: "t-otte", mpInternalId: "otte", wahlperiode: 21, dissents: 9, ballotsCast: 10 },
]

// --- a closed period: every mandate ends -------------------------------------

const END = "2025-03-25"
const closed = [
  mp("a", 20, "SPD", { start: "2021-10-26", end: END }),
  mp("b", 20, "SPD", { start: "2021-10-26", end: "2023-06-30" }),
  mp("b2", 20, "SPD", { start: "2023-07-01", end: END }),
  mp("c", 20, "FDP", { start: "2021-10-26", end: END }),
]
const closedScores = [
  score("a", 20, 50),
  score("b", 20, 20),
  score("b2", 20, 30),
  score("c", 20, 40),
]

function ctxFor() {
  return recordingCtx({
    mps: [...running, ...closed],
    activityScores: [...runningScores, ...closedScores],
    dissentTallies: runningTallies,
    voteSheets: [],
  }).ctx
}

type BoardResult = {
  rows: Array<{ mpInternalId: string; rank: number }>
  total: number
  departed: number
}
const ids = (result: { rows: Array<{ mpInternalId: string }> }) =>
  result.rows.map((row) => row.mpInternalId)

describe("a running period ranks sitting members only", () => {
  test("the default board: departed members are not at the bottom, nor anywhere", async () => {
    const metric = handlerOf<object, BoardResult>(getMetricRankings)
    const result = await metric(ctxFor(), { wahlperiode: 21, month: null, metric: "totalScore" })
    expect(ids(result)).toEqual(["merz", "dröge", "spahn", "successor"])
    expect(result.rows.map((row) => row.rank)).toEqual([1, 2, 3, 4])
    expect(result.total).toBe(4)
    expect(result.departed).toBe(2)
  })

  test("ascending reads the same population — the least-active end names no departed member", async () => {
    const metric = handlerOf<object, BoardResult>(getMetricRankings)
    const result = await metric(ctxFor(), {
      wahlperiode: 21,
      month: null,
      metric: "totalScore",
      direction: "asc",
    })
    expect(ids(result)).not.toContain("otte")
    expect(ids(result)).not.toContain("baerbock")
    expect(result.departed).toBe(2)
  })

  test("a filter counts only the departed members it admits", async () => {
    const metric = handlerOf<object, BoardResult>(getMetricRankings)
    const result = await metric(ctxFor(), {
      wahlperiode: 21,
      month: null,
      metric: "totalScore",
      fraktion: "BÜNDNIS 90/DIE GRÜNEN",
    })
    expect(ids(result)).toEqual(["dröge"])
    expect(result.departed).toBe(1)
  })

  test("the per-month, rising and cross-party boards compare the same population", async () => {
    const normalised = handlerOf<object, BoardResult>(getNormalisedRankings)
    const perMonth = await normalised(ctxFor(), { wahlperiode: 21, month: null })
    expect(ids(perMonth)).not.toContain("otte")
    expect(perMonth.departed).toBe(2)

    // Otte's month rose by 50 against Merz's 20 — and is still not on the board.
    const rising = handlerOf<object, BoardResult>(getRisingRankings)
    const rose = await rising(ctxFor(), {
      wahlperiode: 21,
      month: "2026-11",
      previousMonth: "2026-10",
    })
    expect(ids(rose)).toEqual(["merz"])
    expect(rose.departed).toBe(1)

    const crossParty = handlerOf<object, BoardResult>(getCrossPartyRankings)
    const dissent = await crossParty(ctxFor(), { wahlperiode: 21 })
    expect(ids(dissent)).toEqual(["merz"])
    expect(dissent.departed).toBe(1)
  })

  test("a month board before a departure still ranks the member who left later", async () => {
    // Baerbock left on 2025-06-30, so she sat through May; Otte left on
    // 2025-06-05 and did too. Departure is judged against the month, not today.
    const metric = handlerOf<object, BoardResult>(getMetricRankings)
    const ctx = recordingCtx({
      mps: running,
      activityScores: [score("baerbock", 21, 7, "2025-05"), score("otte", 21, 3, "2025-05")],
    }).ctx
    const may = await metric(ctx, { wahlperiode: 21, month: "2025-05", metric: "totalScore" })
    expect(ids(may)).toEqual(["baerbock", "otte"])
    expect(may.departed).toBe(0)
  })

  test("the home page's boards leave departed members out at both ends", async () => {
    const rankings = handlerOf<object, Array<{ mpInternalId: string }>>(getRankings)
    const base = { wahlperiode: 21, month: null, limit: 5, sittingOnly: true }
    // The recorder ignores `.order()` and returns fixture order, so assert on
    // membership rather than position.
    const top = await rankings(ctxFor(), { ...base, direction: "desc" })
    const bottom = await rankings(ctxFor(), {
      ...base,
      direction: "asc",
      requireFullDataBasis: true,
    })
    for (const board of [top, bottom]) {
      const names = board.map((row) => row.mpInternalId)
      expect(names).not.toContain("otte")
      expect(names).not.toContain("baerbock")
    }
    expect(top.map((row) => row.mpInternalId).sort()).toEqual(
      ["dröge", "merz", "spahn", "successor"].sort(),
    )
  })

  test("without `sittingOnly` the home query is unchanged — the pipeline scripts count with it", async () => {
    const rankings = handlerOf<object, Array<{ mpInternalId: string }>>(getRankings)
    const rows = await rankings(ctxFor(), { wahlperiode: 21, month: null, limit: 50 })
    expect(rows).toHaveLength(6)
  })
})

describe("a closed period keeps every mandate", () => {
  test("no board of a closed period is emptied, and successors stay on it", async () => {
    const metric = handlerOf<object, BoardResult>(getMetricRankings)
    const result = await metric(ctxFor(), { wahlperiode: 20, month: null, metric: "totalScore" })
    // `b2` succeeded `b` after the period's fullest day; `peakSitting` would
    // have dropped one of them. A finished period ranks all four.
    expect(ids(result)).toEqual(["a", "c", "b2", "b"])
    expect(result.total).toBe(4)
    expect(result.departed).toBe(0)
  })

  test("the home board's `sittingOnly` is a no-op on a closed period", async () => {
    const rankings = handlerOf<object, Array<{ mpInternalId: string }>>(getRankings)
    const rows = await rankings(ctxFor(), {
      wahlperiode: 20,
      month: null,
      limit: 10,
      sittingOnly: true,
    })
    expect(rows).toHaveLength(4)
  })
})

type Comparison = {
  parties: Array<{
    partyKey: string
    mandates: number
    scored: number
    means: { totalScore: number }
    medianScore: number
  }>
  totalMandates: number
  totalScored: number
  departed: number
}

describe("the group means", () => {
  test("in a running period they average sitting members only", async () => {
    const comparison = handlerOf<object, Comparison>(getPartyComparison)
    const result = await comparison(ctxFor(), { wahlperiode: 21 })
    const union = result.parties.find((row) => row.partyKey === "cdu-csu")
    const greens = result.parties.find((row) => row.partyKey === "gruene")
    // CDU/CSU: Merz 100, Spahn 80, the successor 60 — not Otte's 5, which
    // would have pulled the mean from 80 to 61.25.
    expect(union?.mandates).toBe(3)
    expect(union?.scored).toBe(3)
    expect(union?.means.totalScore).toBe(80)
    expect(union?.medianScore).toBe(80)
    // Greens: Dröge alone, not averaged with Baerbock's 10.
    expect(greens?.means.totalScore).toBe(90)
    expect(result.totalMandates).toBe(4)
    expect(result.totalScored).toBe(4)
    expect(result.departed).toBe(2)
  })

  test("in a closed period they average every mandate", async () => {
    const comparison = handlerOf<object, Comparison>(getPartyComparison)
    const result = await comparison(ctxFor(), { wahlperiode: 20 })
    const spd = result.parties.find((row) => row.partyKey === "spd")
    expect(spd?.mandates).toBe(3)
    expect(spd?.means.totalScore).toBeCloseTo((50 + 20 + 30) / 3)
    expect(result.departed).toBe(0)
    expect(result.totalMandates).toBe(4)
  })

  test("a group's own list keeps a departed member, dated and unranked", async () => {
    const members = handlerOf<
      object,
      {
        rows: Array<{ mpInternalId: string; rank: number; departedOn: string | null }>
        scored: number
        total: number
      }
    >(getPartyMembers)
    const result = await members(ctxFor(), { wahlperiode: 21, party: "cdu-csu" })
    expect(result.rows.map((row) => [row.mpInternalId, row.rank, row.departedOn])).toEqual([
      ["merz", 1, null],
      ["spahn", 2, null],
      ["successor", 3, null],
      ["otte", 0, "2025-06-05"],
    ])
    expect(result.total).toBe(4)
    expect(result.scored).toBe(4)
  })

  test("a closed period's group list dates nobody as departed", async () => {
    const members = handlerOf<
      object,
      { rows: Array<{ mpInternalId: string; rank: number; departedOn: string | null }> }
    >(getPartyMembers)
    const result = await members(ctxFor(), { wahlperiode: 20, party: "spd" })
    expect(result.rows.every((row) => row.departedOn === null)).toBe(true)
    expect(result.rows.map((row) => row.rank)).toEqual([1, 2, 3])
  })
})
