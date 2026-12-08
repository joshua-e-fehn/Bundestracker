import { describe, expect, test } from "bun:test"
import type { AreaInputs } from "../lib/scoring"
import { finaliseScores, gatherPeriod, getRankings, narrow } from "./activityScores"
import { handlerOf, recordingCtx } from "./lib/readRecorder.testing"

/**
 * Phase 2 of the percentile score (ENG-368/369), run against an in-memory
 * fixture: who is in the reference, what is written, what it costs to read,
 * and who the least-active board may name.
 *
 * `recordingCtx` models reads only; `writable` below adds `patch` and `insert`
 * over the same rows so the handler can be called as Convex would call it.
 */

type Row = Record<string, unknown> & { _id: string }

function writable(tables: Record<string, Row[]>) {
  const { ctx, cost } = recordingCtx(tables)
  let next = 0
  const db = ctx.db as unknown as Record<string, unknown>
  db.patch = async (id: string, fields: Record<string, unknown>) => {
    for (const rows of Object.values(tables)) {
      const row = rows.find((r) => r._id === id)
      if (row) Object.assign(row, fields)
    }
  }
  db.insert = async (table: string, fields: Record<string, unknown>) => {
    const id = `${table}-${next++}`
    tables[table] = tables[table] ?? []
    tables[table].push({ _id: id, ...fields })
    return id
  }
  const meta = ctx as unknown as Record<string, unknown>
  meta.runMutation = async () => null
  return { ctx, cost, tables }
}

const WP = 21
const START = "2025-03-25"

function inputs(seed: number, months = 20): AreaInputs {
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

function fixture() {
  const mps: Row[] = []
  const scores: Row[] = []
  const add = (id: string, fraktion: string, seed: number, months = 20) => {
    mps.push({
      _id: `mp-${id}`,
      internalId: id,
      wahlperiode: WP,
      name: id,
      fraktion,
      dipPersonId: `dip-${id}`,
      datesInOffice: { start: START, end: null },
    })
    scores.push({
      _id: `s-${id}`,
      mpInternalId: id,
      wahlperiode: WP,
      month: null,
      totalScore: 1234,
      areaInputs: inputs(seed, months),
    })
  }
  for (let i = 0; i < 12; i++) add(`spd-${i}`, "SPD", i)
  for (let i = 0; i < 12; i++) add(`afd-${i}`, "AfD", i + 3)
  add("minister", "SPD", 5)
  add("lone", "fraktionslos", 2)
  add("newcomer", "AfD", 4, 3)
  // A row from before ENG-368: no phase-1 inputs yet.
  mps.push({
    _id: "mp-old",
    internalId: "old",
    wahlperiode: WP,
    name: "old",
    fraktion: "SPD",
    dipPersonId: "dip-old",
    datesInOffice: { start: START, end: null },
  })
  scores.push({ _id: "s-old", mpInternalId: "old", wahlperiode: WP, month: null, totalScore: 9999 })
  const governmentOffices: Row[] = [
    {
      _id: "o1",
      mpInternalId: "minister",
      wahlperiode: WP,
      kind: "bundesminister",
      startDate: "2025-05-06",
      endDate: null,
    },
  ]
  return { mps, activityScores: scores, governmentOffices, scoreParameters: [] as Row[] }
}

const finalise = handlerOf<{ wahlperiode: number; month: string | null }, Record<string, unknown>>(
  finaliseScores,
)

describe("finaliseScores", () => {
  test("writes every row, keeps office holders out of the reference, stores parameters", async () => {
    const { ctx, tables } = writable(fixture())
    const result = await finalise(ctx, { wahlperiode: WP, month: null })

    // 24 backbenchers; minister (office), lone (fraktionslos) and newcomer
    // (< 6 months) are scored against them but not part of them.
    expect(result.referenceSize).toBe(24)
    const byId = new Map(tables.activityScores.map((row) => [row.mpInternalId, row]))
    const minister = byId.get("minister") as Row & { areaScores: Record<string, unknown> }
    expect(minister.areaScores.office).toBe("government")
    expect(minister.areaScores.inReference).toBe(false)
    expect(typeof minister.totalScore).toBe("number")
    expect(minister.totalScore).toBeLessThanOrEqual(100)

    const lone = byId.get("lone") as Row & { areaScores: { areas: Array<{ area: string }> } }
    expect(lone.areaScores.areas.map((a) => a.area)).not.toContain("initiatives")

    // The pre-ENG-368 row drops off the old absolute scale instead of
    // outranking every percentile score.
    const old = byId.get("old") as Row & { areaScores: { areas: unknown[] } }
    expect(old.totalScore).toBe(0)
    expect(old.areaScores.areas).toEqual([])

    for (const row of tables.activityScores) {
      expect(Number.isFinite(row.totalScore as number)).toBe(true)
    }
    expect(tables.scoreParameters).toHaveLength(1)
    const params = tables.scoreParameters[0] as Row & { reliability: Array<{ fraktion: string }> }
    expect(params.reliability.map((e) => e.fraktion).sort()).toEqual(["afd", "spd"])
  })

  test("reads the window, the roster and the offices once each — no fetch by id", async () => {
    const { ctx, cost } = writable(fixture())
    await finalise(ctx, { wahlperiode: WP, month: null })
    const tablesRead = cost.reads.map((read) => read.table)
    expect(tablesRead.filter((t) => t === "activityScores")).toHaveLength(1)
    expect(tablesRead.filter((t) => t === "mps")).toHaveLength(1)
    expect(tablesRead.filter((t) => t === "governmentOffices")).toHaveLength(1)
    expect(cost.gets).toBe(0)
    // rows + roster + offices + the parameter lookup: linear in the roster,
    // so WP20's 772 rows read ~1 550 documents against a 32 000 limit.
    expect(cost.documents).toBe(28 + 28 + 1)
  })

  test("a month never finalised before freezes the period first", async () => {
    const tables = fixture()
    for (const row of [...tables.activityScores]) {
      tables.activityScores.push({ ...row, _id: `${row._id}-m`, month: "2026-11" })
    }
    const { ctx } = writable(tables)
    await finalise(ctx, { wahlperiode: WP, month: "2026-11" })
    const months = (tables.scoreParameters as Array<Row & { month: string | null }>).map(
      (row) => row.month,
    )
    expect(months).toEqual([null, "2026-11"])
    const [period, month] = tables.scoreParameters as Array<Row & { slope: number }>
    expect(month.slope).toBe(period.slope)
  })

  test("the least-active board never names an office holder", async () => {
    const { ctx, tables } = writable(fixture())
    await finalise(ctx, { wahlperiode: WP, month: null })
    // Put the minister at the very bottom.
    const minister = tables.activityScores.find((row) => row.mpInternalId === "minister") as Row
    minister.totalScore = -1
    // dissentTallies is read per returned row.
    tables.dissentTallies = []
    const rankings = handlerOf<object, Array<{ mpInternalId: string }>>(getRankings)
    const bottom = await rankings(ctx, {
      wahlperiode: WP,
      month: null,
      direction: "asc",
      limit: 50,
      requireFullDataBasis: true,
    })
    expect(bottom.map((row) => row.mpInternalId)).not.toContain("minister")
  })
})

describe("phase 1 inputs", () => {
  test("delivered words, 1/N credit, rapporteurships, excused ballots and chairs", async () => {
    const id = "bt-1"
    const { ctx } = recordingCtx({
      activities: [
        {
          _id: "a1",
          mpInternalId: id,
          wahlperiode: WP,
          date: "2026-07-01",
          aktivitaetsart: "Kleine Anfrage",
          signerCount: 4,
        },
        {
          _id: "a2",
          mpInternalId: id,
          wahlperiode: WP,
          date: "2026-08-03",
          aktivitaetsart: "Frage",
          signerCount: 300,
        },
        {
          _id: "a3",
          mpInternalId: id,
          wahlperiode: WP,
          date: "2026-07-09",
          aktivitaetsart: "Berichterstattung",
        },
        {
          _id: "a4",
          mpInternalId: id,
          wahlperiode: WP,
          date: "2026-07-09",
          aktivitaetsart: "Zusatzfrage",
        },
        {
          _id: "a5",
          mpInternalId: id,
          wahlperiode: WP,
          date: "2026-07-10",
          aktivitaetsart: "Antrag",
          chamber: "BR",
        },
      ],
      speeches: [
        {
          _id: "s1",
          mpInternalId: id,
          wahlperiode: WP,
          protocolDate: "2026-07-02",
          wordCount: 500,
        },
        {
          _id: "s2",
          mpInternalId: id,
          wahlperiode: WP,
          protocolDate: "2026-07-02",
          wordCount: 300,
          zuProtokoll: true,
        },
        {
          _id: "s3",
          mpInternalId: id,
          wahlperiode: WP,
          protocolDate: "2026-07-03",
          wordCount: 200,
          segmentKind: "fragestunde",
          zuProtokoll: false,
        },
      ],
      voteRecords: [
        {
          _id: "v1",
          mpInternalId: id,
          wahlperiode: WP,
          date: "2026-07-04",
          vote: "yes",
          remark: null,
        },
        {
          _id: "v2",
          mpInternalId: id,
          wahlperiode: WP,
          date: "2026-07-05",
          vote: "absent",
          remark: "gesetzlicher Mutterschutz",
        },
        {
          _id: "v3",
          mpInternalId: id,
          wahlperiode: WP,
          date: "2026-07-06",
          vote: "absent",
          remark: null,
        },
      ],
      committeeMemberships: [
        {
          _id: "c1",
          mpInternalId: id,
          wahlperiode: WP,
          committeeName: "Haushaltsausschuss",
          role: "Vorsitzende",
          startDate: "2025-05-20",
          endDate: null,
        },
      ],
    })
    const period = await gatherPeriod(ctx, id, WP)
    const span = { start: "2025-03-25", end: null }
    const whole = narrow(period, span, null, "2026-12-08")
    expect(whole.area.speakWords).toBe(700)
    expect(whole.counts.speechWords).toBe(1000)
    expect(whole.area.initCredit).toBe(1.25)
    expect(whole.area.initOdd).toBe(0.25)
    expect(whole.area.initEven).toBe(1)
    expect(whole.area.rapporteurships).toBe(1)
    expect(whole.area.votesEligible).toBe(2)
    expect(whole.area.votesCast).toBe(1)
    expect(whole.participation).toEqual({ cast: 1, eligible: 3 })
    expect(whole.area.chair).toBe(true)
    expect(whole.area.months).toBeCloseTo(624 / 30.4375, 10)

    const july = narrow(period, span, "2026-07", "2026-12-08")
    expect(july.area.months).toBe(1)
    expect(july.area.initCredit).toBe(0.25)
  })
})
