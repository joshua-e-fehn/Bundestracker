import { describe, expect, test } from "bun:test"
import { absenceDuring, absenceOverlaps } from "../lib/absences"
import { finaliseScores, getMonthlyScoresByMP, getRankings } from "./activityScores"
import { handlerOf, recordingCtx, writableCtx } from "./lib/readRecorder.testing"
import { getMandateAbsences, replaceMandateAbsences } from "./mandateAbsences"
import { getPartyMembers } from "./parties"
import { getMetricRankings, getRisingRankings } from "./rankings"
import schema from "./schema"

/**
 * Documented absences (lib/absences.ts): a member who cannot exercise the
 * mandate for a published reason keeps a visible score but is not ranked, not
 * in the reference, never named least active, and every board that leaves
 * them out says how many and why.
 */

type Row = Record<string, unknown> & { _id: string }

const WP = 21
const START = "2025-03-25"

const trabert = {
  mpInternalId: "absent",
  wahlperiode: WP,
  reasonCategory: "health",
  extent: "full",
  startDate: START,
  endDate: null,
  selfReported: false,
  reasonDe: "Gesundheitliche Gründe",
  reasonEn: "Health",
  sourceUrl: "https://example.org/statement",
  sourcePublisher: "Die Linke",
  sourceTitle: "Statement",
  sourceDate: "2025-08-19",
}

function inputs(seed: number) {
  const months = 20
  return {
    months,
    speakWords: 400 * months * ((seed % 7) + 1),
    rapporteurships: (seed % 5) * 2,
    chair: false,
    initCredit: (seed % 3) * months,
    initOdd: (seed % 3) * (months / 2),
    initEven: (seed % 3) * (months / 2) + (seed % 2),
    monthsOdd: months / 2,
    monthsEven: months / 2,
    votesCast: 90 - (seed % 4),
    votesEligible: 96,
  }
}

function fixture(withAbsence = true) {
  const mps: Row[] = []
  const activityScores: Row[] = []
  const add = (id: string, fraktion: string, seed: number, zero = false) => {
    mps.push({
      _id: `mp-${id}`,
      internalId: id,
      wahlperiode: WP,
      name: id,
      fraktion,
      party: fraktion,
      dipPersonId: `dip-${id}`,
      datesInOffice: { start: START, end: null },
      birthDate: null,
      federalState: null,
      electionMethod: null,
    })
    const base = {
      wahlperiode: WP,
      totalScore: 0,
      motionCount: 0,
      speechCount: 0,
      speechWordCount: 0,
      questionCount: 0,
      reportCount: 0,
      voteParticipationRate: 0,
      committeeCount: 0,
      billSponsorshipCount: 0,
      scoreBreakdown: {},
    }
    const own = zero
      ? {
          months: 20,
          speakWords: 0,
          rapporteurships: 0,
          chair: false,
          initCredit: 0,
          initOdd: 0,
          initEven: 0,
          monthsOdd: 10,
          monthsEven: 10,
          votesCast: 0,
          votesEligible: 96,
        }
      : inputs(seed)
    activityScores.push({ _id: `s-${id}`, mpInternalId: id, month: null, ...base, areaInputs: own })
    activityScores.push({
      _id: `m-${id}`,
      mpInternalId: id,
      month: "2026-11",
      ...base,
      areaInputs: { ...own, months: 1, monthsOdd: 1, monthsEven: 0 },
    })
  }
  for (let i = 0; i < 12; i++) add(`linke-${i}`, "Die Linke", i)
  for (let i = 0; i < 12; i++) add(`spd-${i}`, "SPD", i + 2)
  add("absent", "Die Linke", 0, true)
  return {
    mps,
    activityScores,
    governmentOffices: [] as Row[],
    scoreParameters: [] as Row[],
    dissentTallies: [] as Row[],
    voteRecords: [] as Row[],
    mandateAbsences: withAbsence ? [{ _id: "a1", ...trabert, createdAt: 1 }] : ([] as Row[]),
  }
}

const finalise = handlerOf<{ wahlperiode: number; month: string | null }, Record<string, unknown>>(
  finaliseScores,
)
type Scored = Row & {
  totalScore: number
  areaScores: { rank: number | null; inReference: boolean; absent?: boolean; areas: unknown[] }
}

describe("lib/absences", () => {
  test("an open absence overlaps every later window; a closed one ends inclusive", () => {
    expect(absenceOverlaps(trabert, "2026-11-01", "2026-11-30")).toBe(true)
    const closed = { ...trabert, endDate: "2025-10-31" }
    expect(absenceOverlaps(closed, "2025-10-31", "2025-11-30")).toBe(true)
    expect(absenceOverlaps(closed, "2025-11-01", "2025-11-30")).toBe(false)
  })

  test("a full absence is shown over a partial one", () => {
    const partial = { ...trabert, extent: "partial" as const, startDate: "2026-01-01" }
    const full = { ...trabert, extent: "full" as const }
    expect(absenceDuring([partial, full], "2026-02-01", "2026-02-28")).toBe(full)
  })
})

describe("phase 2 with a documented absence", () => {
  test("scored and flagged, but neither ranked nor in the reference", async () => {
    const { ctx, tables } = writableCtx(fixture())
    const result = await finalise(ctx, { wahlperiode: WP, month: null })
    const absent = tables.activityScores.find(
      (row) => row.mpInternalId === "absent" && row.month === null,
    ) as Scored
    expect(absent.areaScores.areas.length).toBeGreaterThan(0)
    expect(absent.areaScores.rank).toBeNull()
    expect(absent.areaScores.inReference).toBe(false)
    expect(absent.areaScores.absent).toBe(true)
    expect(result.referenceSize).toBe(24)
    expect(result.rankedCount).toBe(24)
  })

  test("without the entry the same member is ranked last and lowers the reference", async () => {
    const { ctx, tables } = writableCtx(fixture(false))
    const result = await finalise(ctx, { wahlperiode: WP, month: null })
    const absent = tables.activityScores.find(
      (row) => row.mpInternalId === "absent" && row.month === null,
    ) as Scored
    expect(absent.areaScores.rank).toBe(25)
    expect(absent.areaScores.absent).toBeUndefined()
    expect(result.referenceSize).toBe(25)
  })
})

describe("the boards", () => {
  async function finalised() {
    const { ctx, tables } = writableCtx(fixture())
    await finalise(ctx, { wahlperiode: WP, month: null })
    await finalise(ctx, { wahlperiode: WP, month: "2026-11" })
    return { ctx, tables }
  }

  type Board = {
    rows: Array<{ mpInternalId: string; absence?: { reasonDe: string } }>
    documentedAbsence: number
  }
  const metric = handlerOf<object, Board>(getMetricRankings)

  test("the score board leaves them out at both ends and counts them", async () => {
    const { ctx } = await finalised()
    for (const direction of ["asc", "desc"] as const) {
      const board = await metric(ctx, {
        wahlperiode: WP,
        month: null,
        metric: "totalScore",
        direction,
      })
      expect(board.rows.map((row) => row.mpInternalId)).not.toContain("absent")
      expect(board.documentedAbsence).toBe(1)
    }
  })

  test("a raw count keeps them descending, with the reason on the row", async () => {
    const { ctx } = await finalised()
    const board = await metric(ctx, { wahlperiode: WP, month: null, metric: "speechCount" })
    const row = board.rows.find((r) => r.mpInternalId === "absent")
    expect(row?.absence?.reasonDe).toBe("Gesundheitliche Gründe")
    expect(board.documentedAbsence).toBe(0)
    const bottom = await metric(ctx, {
      wahlperiode: WP,
      month: null,
      metric: "speechCount",
      direction: "asc",
    })
    expect(bottom.rows.map((r) => r.mpInternalId)).not.toContain("absent")
    expect(bottom.documentedAbsence).toBe(1)
  })

  test("the home page's least-active cards never name them", async () => {
    const { ctx } = await finalised()
    const home = handlerOf<object, Array<{ mpInternalId: string }>>(getRankings)
    const bottom = await home(ctx, {
      wahlperiode: WP,
      month: null,
      direction: "asc",
      limit: 50,
      requireFullDataBasis: true,
      sittingOnly: true,
    })
    expect(bottom.map((row) => row.mpInternalId)).not.toContain("absent")
  })

  test("takes effect from the table before the next rescore", async () => {
    // Finalised without the entry, then the entry lands: the boards already
    // leave the member out.
    const { ctx, tables } = writableCtx(fixture(false))
    await finalise(ctx, { wahlperiode: WP, month: null })
    tables.mandateAbsences.push({ _id: "a1", ...trabert, createdAt: 1 })
    const board = await metric(ctx, {
      wahlperiode: WP,
      month: null,
      metric: "totalScore",
      direction: "asc",
    })
    expect(board.rows.map((row) => row.mpInternalId)).not.toContain("absent")
    expect(board.documentedAbsence).toBe(1)
  })

  test("rising leaves them out and counts them", async () => {
    const { ctx, tables } = await finalised()
    for (const row of tables.activityScores.filter((r) => r.month === "2026-11")) {
      tables.activityScores.push({ ...row, _id: `${row._id}-oct`, month: "2026-10" })
    }
    const rising = handlerOf<object, Board>(getRisingRankings)
    const board = await rising(ctx, { wahlperiode: WP, month: "2026-11", previousMonth: "2026-10" })
    expect(board.rows.map((row) => row.mpInternalId)).not.toContain("absent")
    expect(board.documentedAbsence).toBe(1)
  })

  test("rising skips a previous month the table covers before the rescore", async () => {
    // Finalised without the entry, then the entry lands — and closes before
    // the current month, so only the previous month falls inside it.
    const { ctx, tables } = writableCtx(fixture(false))
    await finalise(ctx, { wahlperiode: WP, month: null })
    await finalise(ctx, { wahlperiode: WP, month: "2026-11" })
    for (const row of tables.activityScores.filter((r) => r.month === "2026-11")) {
      tables.activityScores.push({ ...row, _id: `${row._id}-oct`, month: "2026-10" })
    }
    tables.mandateAbsences.push({ _id: "a1", ...trabert, endDate: "2026-10-31", createdAt: 1 })
    const rising = handlerOf<object, Board & { notComparable: number }>(getRisingRankings)
    const board = await rising(ctx, { wahlperiode: WP, month: "2026-11", previousMonth: "2026-10" })
    expect(board.rows.map((row) => row.mpInternalId)).not.toContain("absent")
  })

  test("a Fraktion's own list does not number them, and says why", async () => {
    const { ctx } = await finalised()
    const members = handlerOf<
      object,
      { rows: Array<{ mpInternalId: string; rank: number; absence?: { reasonDe: string } }> }
    >(getPartyMembers)
    const result = await members(ctx, { wahlperiode: WP, party: "linke" })
    const row = result.rows.find((r) => r.mpInternalId === "absent")
    expect(row?.rank).toBe(0)
    expect(row?.absence?.reasonDe).toBe("Gesundheitliche Gründe")
    expect(result.rows.filter((r) => r.rank > 0)).toHaveLength(12)
  })

  test("the trend chart marks the months", async () => {
    const { ctx } = await finalised()
    const monthly = handlerOf<object, Array<{ month: string; absent: boolean }>>(
      getMonthlyScoresByMP,
    )
    const rows = await monthly(ctx, { mpInternalId: "absent", wahlperiode: WP })
    expect(rows.find((row) => row.month === "2026-11")?.absent).toBe(true)
  })
})

describe("the mandateAbsences table", () => {
  test("the read model declares every stored field except createdAt", () => {
    const validator = JSON.parse(
      (getMandateAbsences as unknown as { exportReturns: () => string }).exportReturns(),
    )
    const declared = Object.keys(validator.value.value).sort()
    const stored = Object.keys(
      (schema.tables.mandateAbsences.validator as unknown as { fields: object }).fields,
    )
      .filter((name) => name !== "createdAt")
      .sort()
    expect(declared).toEqual(stored)
  })

  test("returns exactly the declared fields", async () => {
    const { ctx } = recordingCtx({ mandateAbsences: [{ _id: "a1", ...trabert, createdAt: 1 }] })
    const read = handlerOf<object, Array<Record<string, unknown>>>(getMandateAbsences)
    const rows = await read(ctx, { wahlperiode: WP, mpInternalId: "absent" })
    expect(rows).toEqual([trabert])
  })

  test("a replace removes entries the file no longer names, even to empty", async () => {
    const { ctx, tables } = writableCtx({
      mps: [{ _id: "mp-absent", internalId: "absent", wahlperiode: WP }],
      mandateAbsences: [{ _id: "a1", ...trabert, createdAt: 1 }],
    })
    // `writableCtx` models patch and insert only; the sweep also deletes.
    const db = ctx.db as unknown as { delete: (id: string) => Promise<void> }
    db.delete = async (id) => {
      tables.mandateAbsences = tables.mandateAbsences.filter((row) => row._id !== id)
    }
    const replace = handlerOf<object, { removed: number }>(replaceMandateAbsences)
    const result = await replace(ctx, { wahlperiode: WP, absences: [] })
    expect(result.removed).toBe(1)
    expect(tables.mandateAbsences).toHaveLength(0)
  })

  test("an entry without an https source is refused", async () => {
    const { ctx } = writableCtx({
      mps: [{ _id: "mp-absent", internalId: "absent", wahlperiode: WP }],
      mandateAbsences: [],
    })
    const replace = handlerOf<object, unknown>(replaceMandateAbsences)
    await expect(
      replace(ctx, { wahlperiode: WP, absences: [{ ...trabert, sourceUrl: "http://x" }] }),
    ).rejects.toThrow("https")
  })
})
