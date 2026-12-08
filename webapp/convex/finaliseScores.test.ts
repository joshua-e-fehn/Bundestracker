import { describe, expect, test } from "bun:test"
import type { AreaInputs } from "../lib/scoring"
import { finaliseScores, gatherPeriod, getRankings, heldOffice, narrow } from "./activityScores"
import { handlerOf, recordingCtx } from "./lib/readRecorder.testing"
import { getMetricRankings, getRisingRankings } from "./rankings"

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

describe("the exposure floor", () => {
  // A successor sworn in a fortnight ago: a handful of records over a tiny
  // exposure is a per-month rate at the top of the chamber. The review's
  // reproduction put such a member at rank 1 of 573 with 96 points.
  function withSuccessor() {
    const tables = fixture()
    tables.mps.push({
      _id: "mp-successor",
      internalId: "successor",
      wahlperiode: WP,
      name: "successor",
      fraktion: "AfD",
      dipPersonId: "dip-successor",
      datesInOffice: { start: "2026-11-24", end: null },
    })
    tables.activityScores.push({
      _id: "s-successor",
      mpInternalId: "successor",
      wahlperiode: WP,
      month: null,
      totalScore: 0,
      areaInputs: {
        months: 14 / 30.4375,
        speakWords: 900,
        rapporteurships: 1,
        chair: false,
        initCredit: 2,
        initOdd: 2,
        initEven: 0,
        monthsOdd: 14 / 30.4375,
        monthsEven: 0,
        votesCast: 2,
        votesEligible: 2,
      },
    })
    return tables
  }

  type Scored = Row & {
    totalScore: number
    areaScores: { rank: number | null; inReference: boolean; areas: unknown[] }
  }

  test("a member under six months gets percentiles but no exact rank", async () => {
    const { ctx, tables } = writable(withSuccessor())
    const result = await finalise(ctx, { wahlperiode: WP, month: null })
    const byId = new Map(tables.activityScores.map((row) => [row.mpInternalId, row as Scored]))
    const successor = byId.get("successor") as Scored
    expect(successor.totalScore).toBeGreaterThan(0)
    expect(successor.areaScores.areas.length).toBeGreaterThan(0)
    expect(successor.areaScores.rank).toBeNull()
    // The fixture's 3-month newcomer is under the floor too.
    expect((byId.get("newcomer") as Scored).areaScores.rank).toBeNull()
    // Ranks count only the members above the floor, and start at 1.
    const ranks = [...byId.values()].flatMap((row) =>
      row.areaScores?.rank != null ? [row.areaScores.rank] : [],
    )
    expect(Math.min(...ranks)).toBe(1)
    expect(result.rankedCount).toBe(ranks.length)
    expect(ranks).toHaveLength(26) // 24 backbenchers, the minister, lone
  })

  test("the home boards and the score boards leave them out and count them", async () => {
    const { ctx, tables } = writable(withSuccessor())
    await finalise(ctx, { wahlperiode: WP, month: null })
    tables.dissentTallies = []
    const home = handlerOf<object, Array<{ mpInternalId: string }>>(getRankings)
    const top = await home(ctx, { wahlperiode: WP, month: null, limit: 50, sittingOnly: true })
    expect(top.map((row) => row.mpInternalId)).not.toContain("successor")
    expect(top.map((row) => row.mpInternalId)).not.toContain("newcomer")

    const metric = handlerOf<
      object,
      { rows: Array<{ mpInternalId: string; rank: number }>; lowExposure: number }
    >(getMetricRankings)
    const board = await metric(ctx, { wahlperiode: WP, month: null, metric: "totalScore" })
    expect(board.rows.map((row) => row.mpInternalId)).not.toContain("successor")
    expect(board.lowExposure).toBe(2)
    // A raw count cannot be inflated by a short tenure: that board keeps them.
    const speeches = await metric(ctx, { wahlperiode: WP, month: null, metric: "speechCount" })
    expect(speeches.lowExposure).toBe(0)
  })
})

describe("rising this month", () => {
  test("a previous month not yet on the percentile scale is not differenced", async () => {
    const tables = fixture()
    for (const row of [...tables.activityScores]) {
      // Last month: finalised before ENG-368, absolute totals and no areas.
      tables.activityScores.push({
        ...row,
        _id: `${row._id}-prev`,
        month: "2026-10",
        totalScore: 400,
        areaInputs: undefined,
      })
      tables.activityScores.push({ ...row, _id: `${row._id}-cur`, month: "2026-11" })
    }
    const { ctx } = writable(tables)
    await finalise(ctx, { wahlperiode: WP, month: "2026-11" })
    const rising = handlerOf<object, { rows: Array<{ change: number }>; notComparable: number }>(
      getRisingRankings,
    )
    const board = await rising(ctx, { wahlperiode: WP, month: "2026-11", previousMonth: "2026-10" })
    expect(board.rows).toHaveLength(0)
    expect(board.notComparable).toBeGreaterThan(0)

    // Once the previous month is finalised too, both are on one scale.
    for (const row of tables.activityScores) {
      if (row.month === "2026-10")
        row.areaInputs = tables.activityScores.find(
          (other) => other._id === String(row._id).replace("-prev", "-cur"),
        )?.areaInputs
    }
    await finalise(ctx, { wahlperiode: WP, month: "2026-10" })
    const after = await rising(ctx, { wahlperiode: WP, month: "2026-11", previousMonth: "2026-10" })
    // Only "old", which has no phase-1 inputs in either month.
    expect(after.notComparable).toBe(1)
    expect(after.rows.length).toBeGreaterThan(0)
    for (const row of after.rows) expect(Math.abs(row.change)).toBeLessThanOrEqual(100)
  })
})

describe("uncomputed scores", () => {
  type Board = {
    rows: Array<{ mpInternalId: string }>
    uncomputed: number
    withheld: number
  }
  const metric = handlerOf<object, Board>(getMetricRankings)

  test("an office holder without phase-1 inputs keeps the office mark", async () => {
    const tables = fixture()
    const minister = tables.activityScores.find((row) => row.mpInternalId === "minister") as Row
    minister.areaInputs = undefined
    const { ctx } = writable(tables)
    await finalise(ctx, { wahlperiode: WP, month: null })
    const row = minister as Row & {
      areaScores: { office: "government" | "praesidium" | null; areas: unknown[] }
    }
    expect(row.areaScores.areas).toEqual([])
    expect(row.areaScores.office).toBe("government")
    expect(heldOffice(row)).toBe(true)

    ;(tables as Record<string, Row[]>).dissentTallies = []
    const home = handlerOf<object, Array<{ mpInternalId: string }>>(getRankings)
    const bottom = await home(ctx, {
      wahlperiode: WP,
      month: null,
      direction: "asc",
      limit: 50,
      requireFullDataBasis: true,
    })
    expect(bottom.map((r) => r.mpInternalId)).not.toContain("minister")
  })

  test("never lead a score board, never sit at its bottom, and are counted", async () => {
    const { ctx, tables } = writable(fixture())
    await finalise(ctx, { wahlperiode: WP, month: null })
    // A row last written before ENG-368: an absolute total, no areas at all.
    tables.mps.push({
      _id: "mp-legacy",
      internalId: "legacy",
      wahlperiode: WP,
      name: "legacy",
      fraktion: "SPD",
      dipPersonId: "dip-legacy",
      datesInOffice: { start: START, end: null },
    })
    tables.activityScores.push({
      _id: "s-legacy",
      mpInternalId: "legacy",
      wahlperiode: WP,
      month: null,
      totalScore: 9000,
    })
    // "old" was finalised with no inputs: a placeholder 0 and an empty area list.
    const old = tables.activityScores.find((row) => row.mpInternalId === "old") as Row
    expect((old as Row & { areaScores: { areas: unknown[] } }).areaScores.areas).toEqual([])
    expect(old.totalScore).toBe(0)

    const top = await metric(ctx, { wahlperiode: WP, month: null, metric: "totalScore" })
    expect(top.rows[0]?.mpInternalId).not.toBe("legacy")
    expect(top.rows.map((r) => r.mpInternalId)).not.toContain("legacy")
    expect(top.rows.map((r) => r.mpInternalId)).not.toContain("old")
    expect(top.uncomputed).toBe(2)

    const bottom = await metric(ctx, {
      wahlperiode: WP,
      month: null,
      metric: "totalScore",
      direction: "asc",
    })
    expect(bottom.rows.map((r) => r.mpInternalId)).not.toContain("old")
    expect(bottom.rows.map((r) => r.mpInternalId)).not.toContain("legacy")
    expect(bottom.uncomputed).toBe(2)

    // A raw-count board ranks counts, which are real for every row.
    const speeches = await metric(ctx, { wahlperiode: WP, month: null, metric: "speechCount" })
    expect(speeches.uncomputed).toBe(0)

    // The home boards apply the same rule.
    tables.dissentTallies = []
    const home = handlerOf<object, Array<{ mpInternalId: string }>>(getRankings)
    const homeTop = await home(ctx, { wahlperiode: WP, month: null, limit: 50, sittingOnly: true })
    expect(homeTop.map((r) => r.mpInternalId)).not.toContain("legacy")
    const homeBottom = await home(ctx, {
      wahlperiode: WP,
      month: null,
      direction: "asc",
      limit: 50,
      requireFullDataBasis: true,
    })
    expect(homeBottom.map((r) => r.mpInternalId)).not.toContain("old")
  })
})

describe("rising: both months must be computed", () => {
  const rising = handlerOf<
    object,
    { rows: Array<{ mpInternalId: string; change: number }>; notComparable: number }
  >(getRisingRankings)

  function twoMonths() {
    const tables = fixture()
    for (const row of [...tables.activityScores]) {
      tables.activityScores.push({ ...row, _id: `${row._id}-prev`, month: "2026-10" })
      tables.activityScores.push({ ...row, _id: `${row._id}-cur`, month: "2026-11" })
    }
    return tables
  }

  test("a missing previous row is not a zero", async () => {
    const tables = twoMonths()
    tables.activityScores = tables.activityScores.filter((row) => row._id !== "s-spd-0-prev")
    const { ctx } = writable(tables)
    await finalise(ctx, { wahlperiode: WP, month: "2026-10" })
    await finalise(ctx, { wahlperiode: WP, month: "2026-11" })
    const board = await rising(ctx, { wahlperiode: WP, month: "2026-11", previousMonth: "2026-10" })
    expect(board.rows.map((r) => r.mpInternalId)).not.toContain("spd-0")
    // spd-0 (no previous row) and old (no inputs in either month).
    expect(board.notComparable).toBe(2)
  })

  test("a previous month finalised with no areas is not comparable", async () => {
    const tables = twoMonths()
    const prev = tables.activityScores.find((row) => row._id === "s-spd-1-prev") as Row
    prev.areaInputs = undefined
    const { ctx } = writable(tables)
    await finalise(ctx, { wahlperiode: WP, month: "2026-10" })
    await finalise(ctx, { wahlperiode: WP, month: "2026-11" })
    expect((prev as Row & { areaScores: { areas: unknown[] } }).areaScores.areas).toEqual([])
    const board = await rising(ctx, { wahlperiode: WP, month: "2026-11", previousMonth: "2026-10" })
    expect(board.rows.map((r) => r.mpInternalId)).not.toContain("spd-1")
    expect(board.rows.map((r) => r.mpInternalId)).not.toContain("old")
    expect(board.notComparable).toBe(2)
    expect(board.rows.length).toBeGreaterThan(0)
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
