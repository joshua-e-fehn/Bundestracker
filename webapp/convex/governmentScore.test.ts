import { describe, expect, test } from "bun:test"
import type { AreaInputs, GOVERNMENT_AREA } from "../lib/scoring"
import { finaliseScores, gatherPeriod, getMonthlyScoresByMP, narrow } from "./activityScores"
import { handlerOf, recordingCtx, writableCtx } from "./lib/readRecorder.testing"
import { getMetricRankings, getRisingRankings } from "./rankings"

/**
 * "Regierungsarbeit im Parlament" (ENG-370) on the Convex side: what phase 1
 * stores for a member in executive office, and what phase 2 writes for them.
 * The model itself is tested against the research in lib/government-score.test.ts.
 */

type Row = Record<string, unknown> & { _id: string }
const WP = 21
const AS_OF = "2026-12-08"
const MANDATE = { start: "2025-03-25", end: null }

const offices: Row[] = [
  // Appointed with the cabinet, dismissed in the July reshuffle.
  {
    _id: "o1",
    mpInternalId: "bt-1",
    wahlperiode: WP,
    kind: "parlamentarischer_staatssekretaer",
    title: "Parlamentarischer Staatssekretär",
    ministry: "Bundesministerium für Gesundheit",
    startDate: "2025-05-06",
    endDate: "2026-07-29",
  },
  // Somebody else's office: read for the formation date, not for bt-1.
  {
    _id: "o2",
    mpInternalId: "bt-2",
    wahlperiode: WP,
    kind: "bundesminister",
    title: "Bundesminister",
    ministry: "Auswärtiges Amt",
    startDate: "2025-05-06",
    endDate: null,
  },
]

function activity(id: string, date: string, aktivitaetsart: string, extra: object = {}): Row {
  return { _id: id, mpInternalId: "bt-1", wahlperiode: WP, date, aktivitaetsart, ...extra }
}

describe("phase 1: government inputs", () => {
  const tables = {
    governmentOffices: offices,
    activities: [
      // Ampel caretaker answer before the cabinet: neither office nor bench.
      activity("a0", "2025-04-10", "Antwort"),
      activity("a1", "2025-06-04", "Antwort"),
      activity("a2", "2025-06-05", "Antwort"),
      activity("a3", "2025-09-10", "Rede", { chamber: "BR" }),
      activity("a4", "2025-09-11", "Rede", {
        description: "Regierungserklärung zum Europäischen Rat",
      }),
      activity("a5", "2025-10-01", "Einleitende Ausführungen und Beantwortung"),
      // After the dismissal: backbench work again.
      activity("a6", "2026-09-01", "Kleine Anfrage", { signerCount: 2 }),
      activity("a7", "2026-09-02", "Berichterstattung"),
      activity("a8", "2026-09-03", "Antwort"),
    ],
    speeches: [
      {
        _id: "s1",
        mpInternalId: "bt-1",
        wahlperiode: WP,
        protocolDate: "2025-06-04",
        wordCount: 600,
      },
      {
        _id: "s2",
        mpInternalId: "bt-1",
        wahlperiode: WP,
        protocolDate: "2025-10-01",
        wordCount: 400,
        segmentKind: "regierungsbefragung",
      },
      {
        _id: "s3",
        mpInternalId: "bt-1",
        wahlperiode: WP,
        protocolDate: "2026-09-02",
        wordCount: 900,
      },
      {
        _id: "s4",
        mpInternalId: "bt-1",
        wahlperiode: WP,
        protocolDate: "2025-06-05",
        wordCount: 300,
        zuProtokoll: true,
      },
    ],
    voteRecords: [
      { _id: "v1", mpInternalId: "bt-1", wahlperiode: WP, date: "2025-06-05", vote: "yes" },
      { _id: "v2", mpInternalId: "bt-1", wahlperiode: WP, date: "2025-07-05", vote: "absent" },
      { _id: "v3", mpInternalId: "bt-1", wahlperiode: WP, date: "2026-10-05", vote: "no" },
      {
        _id: "v4",
        mpInternalId: "bt-1",
        wahlperiode: WP,
        date: "2025-12-01",
        vote: "absent",
        remark: "gesetzlicher Mutterschutz",
      },
      {
        _id: "v5",
        mpInternalId: "bt-1",
        wahlperiode: WP,
        date: "2026-01-10",
        vote: "absent",
        remark: "gesetzlicher Mutterschutz",
      },
    ],
    committeeMemberships: [],
  }

  test("splits the period into office and backbench days, and counts only person-signed work", async () => {
    const { ctx, cost } = recordingCtx(tables)
    const period = await gatherPeriod(ctx, "bt-1", WP)
    expect(cost.gets).toBe(0)
    // One extra read for the offices, scoped to the period.
    const officeReads = cost.reads.filter((r) => r.table === "governmentOffices")
    expect(officeReads).toHaveLength(1)
    expect(officeReads[0].eq.map((e) => e.field)).toContain("wahlperiode")

    const whole = narrow(period, MANDATE, null, AS_OF)
    const g = whole.area.government as NonNullable<AreaInputs["government"]>
    expect(g).toBeDefined()
    // 2025-05-06 … 2026-07-28 inclusive.
    expect(g.officeMonths * 30.4375).toBeCloseTo(449, 6)
    // Leave from the first to the last excused ballot: 2025-12-01 … 2026-01-10.
    expect(g.leaveMonths * 30.4375).toBeCloseTo(41, 6)
    expect(g.answers).toBe(2) // not the caretaker answer, not the one after dismissal
    expect(g.bundesrat).toBe(1)
    expect(g.declarations).toBe(1)
    // DIP's Befragung record and the protocol's Befragung turn are one sitting.
    expect(g.befragungen).toBe(1)
    expect(g.speakWords).toBe(1000) // delivered words in office
    expect(g.votesEligible).toBe(2)
    expect(g.votesCast).toBe(1)

    const bench = g.backbench as NonNullable<typeof g.backbench>
    // 2026-07-29 … 2026-12-08 inclusive; the caretaker weeks before 2025-05-06
    // belong to neither side.
    expect(bench.months * 30.4375).toBeCloseTo(133, 6)
    expect(bench.initCredit).toBe(0.5)
    expect(bench.rapporteurships).toBe(1)
    expect(bench.speakWords).toBe(900)
    expect(bench.votesEligible).toBe(1)
    expect(bench.votesCast).toBe(1)

    // The member's own backbench columns are unchanged by any of this.
    expect(whole.area.initCredit).toBe(0.5)
    expect(whole.area.speakWords).toBe(1900)
  })

  test("a month entirely in office has no backbench part; one without office has no block", async () => {
    const { ctx } = recordingCtx(tables)
    const period = await gatherPeriod(ctx, "bt-1", WP)
    const june = narrow(period, MANDATE, "2025-06", AS_OF)
    expect(june.area.government?.backbench).toBeNull()
    expect(june.area.government?.answers).toBe(2)
    const october = narrow(period, MANDATE, "2026-10", AS_OF)
    expect(october.area.government).toBeUndefined()
  })
})

// --- phase 2 -----------------------------------------------------------------------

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

function phase2Fixture() {
  const mps: Row[] = []
  const scores: Row[] = []
  const add = (id: string, fraktion: string, area: AreaInputs) => {
    mps.push({
      _id: `mp-${id}`,
      internalId: id,
      wahlperiode: WP,
      name: id,
      fraktion,
      datesInOffice: MANDATE,
    })
    scores.push({
      _id: `s-${id}`,
      mpInternalId: id,
      wahlperiode: WP,
      month: null,
      totalScore: 0,
      areaInputs: area,
    })
  }
  for (let i = 0; i < 12; i++) add(`spd-${i}`, "SPD", inputs(i))
  for (let i = 0; i < 12; i++) add(`afd-${i}`, "AfD", inputs(i + 3))
  const govBlock = (answers: number, bundesrat: number) => ({
    officeMonths: 19,
    leaveMonths: 0,
    speakWords: 20_000,
    answers,
    befragungen: 0,
    declarations: 0,
    bundesrat,
    votesCast: 90,
    votesEligible: 96,
    backbench: null,
  })
  add("psts-a", "SPD", { ...inputs(1), government: govBlock(300, 2) })
  add("psts-b", "SPD", { ...inputs(2), government: govBlock(150, 0) })
  // Recomputed before ENG-370: office on record, no government inputs yet.
  add("psts-stale", "SPD", inputs(4))
  const governmentOffices: Row[] = ["psts-a", "psts-b", "psts-stale"].map((id) => ({
    _id: `o-${id}`,
    mpInternalId: id,
    wahlperiode: WP,
    kind: "parlamentarischer_staatssekretaer",
    title: "Parlamentarische Staatssekretärin",
    ministry: "Bundesministerium der Finanzen",
    startDate: "2025-05-06",
    endDate: null,
  }))
  return { mps, activityScores: scores, governmentOffices, scoreParameters: [] as Row[] }
}

const finalise = handlerOf<{ wahlperiode: number; month: string | null }, Record<string, unknown>>(
  finaliseScores,
)

type Stored = Row & {
  totalScore: number
  areaScores: {
    areas: Array<{ area: string; weight: number }>
    government?: { tier: string; title: string; parts: unknown[]; limitedData: boolean }
    office: string | null
    inReference: boolean
    rank: number | null
  }
}

describe("phase 2: the government area", () => {
  test("office holders get the government area, the badge, a rank — and move no one else", async () => {
    const { ctx, tables } = writableCtx(phase2Fixture())
    const result = await finalise(ctx, { wahlperiode: WP, month: null })
    expect(result.referenceSize).toBe(24)
    const byId = new Map(
      (tables.activityScores as Stored[]).map((row) => [row.mpInternalId as string, row]),
    )

    const a = byId.get("psts-a") as Stored
    const area: typeof GOVERNMENT_AREA = "government"
    expect(a.areaScores.areas.map((x) => x.area)).toEqual(["speaking", area, "voting"])
    expect(a.areaScores.areas.map((x) => x.weight)).toEqual([30, 60, 10])
    expect(a.areaScores.government?.tier).toBe("answering")
    expect(a.areaScores.government?.title).toBe("Parlamentarische Staatssekretärin")
    expect(a.areaScores.government?.limitedData).toBe(false)
    expect(a.areaScores.office).toBe("government")
    expect(a.areaScores.inReference).toBe(false)
    expect(a.areaScores.rank).not.toBeNull()
    // Within one ministry, the PStS who answered and spoke in the Bundesrat more
    // scores higher.
    expect(a.totalScore).toBeGreaterThan((byId.get("psts-b") as Stored).totalScore)

    // A row recomputed before ENG-370 keeps the backbench areas until its next
    // phase 1 — still badged, still out of the reference.
    const stale = byId.get("psts-stale") as Stored
    expect(stale.areaScores.government).toBeUndefined()
    expect(stale.areaScores.areas.map((x) => x.area)).toContain("committee")
    expect(stale.areaScores.office).toBe("government")

    // Backbench members score exactly what the backbench formula gives them.
    const { ctx: ctx2, tables: without } = writableCtx(phase2Fixture())
    without.activityScores = (without.activityScores as Stored[]).map((row) =>
      String(row.mpInternalId).startsWith("psts")
        ? { ...row, areaInputs: { ...(row.areaInputs as AreaInputs), government: undefined } }
        : row,
    )
    await finalise(ctx2, { wahlperiode: WP, month: null })
    for (const row of without.activityScores as Stored[]) {
      if (String(row.mpInternalId).startsWith("psts")) continue
      expect(row.totalScore).toBe((byId.get(row.mpInternalId as string) as Stored).totalScore)
    }
  })
})

// --- statutory leave in office (the Hubertz case) ----------------------------------

/** Hubertz's real excused ballots (WP21, "gesetzlicher Mutterschutz"): one
 * leave span 2025-11-28 … 2026-03-05, which covers all of January 2026. */
const HUBERTZ_LEAVE = [
  "2025-11-28",
  "2025-12-04",
  "2025-12-05",
  "2025-12-18",
  "2025-12-19",
  "2026-01-30",
  "2026-02-27",
  "2026-03-05",
]

describe("a month on statutory leave in office", () => {
  const minister = {
    _id: "o-h",
    mpInternalId: "hubertz",
    wahlperiode: WP,
    kind: "bundesminister",
    title: "Bundesministerin",
    ministry: "Bundesministerium für Wohnen, Stadtentwicklung und Bauwesen",
    startDate: "2025-05-06",
    endDate: null,
  }

  test("phase 1 nets the whole of January 2026 off the office exposure", async () => {
    const { ctx } = recordingCtx({
      governmentOffices: [minister],
      activities: [],
      speeches: [],
      voteRecords: HUBERTZ_LEAVE.map((date, i) => ({
        _id: `h${i}`,
        mpInternalId: "hubertz",
        wahlperiode: WP,
        date,
        vote: "absent",
        remark: "gesetzlicher Mutterschutz",
      })),
      committeeMemberships: [],
    })
    const period = await gatherPeriod(ctx, "hubertz", WP)
    const january = narrow(period, MANDATE, "2026-01", AS_OF).area.government
    expect(january?.officeMonths).toBe(1)
    expect(january?.leaveMonths).toBe(1)
    expect(january?.backbench).toBeNull()
  })

  function monthFixture() {
    const fixture = phase2Fixture()
    const january = (row: Row): Row => ({ ...row, _id: `${row._id}-jan`, month: "2026-01" })
    const december = (row: Row): Row => ({ ...row, _id: `${row._id}-dec`, month: "2025-12" })
    const monthly = (area: AreaInputs): AreaInputs => ({
      ...area,
      months: 1,
      monthsOdd: 0.5,
      monthsEven: 0.5,
    })
    const rows = fixture.activityScores
      .filter((row) => !String(row.mpInternalId).startsWith("psts"))
      .map((row) => ({ ...row, areaInputs: monthly(row.areaInputs as AreaInputs) }))
    fixture.mps.push({
      _id: "mp-hubertz",
      internalId: "hubertz",
      wahlperiode: WP,
      name: "hubertz",
      fraktion: "SPD",
      datesInOffice: MANDATE,
    })
    const gov = (leaveMonths: number) => ({
      ...monthly(inputs(5)),
      government: {
        officeMonths: 1,
        leaveMonths,
        speakWords: 0,
        answers: 0,
        befragungen: 0,
        declarations: 0,
        bundesrat: 0,
        votesCast: 0,
        votesEligible: 0,
        backbench: null,
      },
    })
    const hubertz = { _id: "s-hubertz", mpInternalId: "hubertz", wahlperiode: WP, totalScore: 0 }
    fixture.activityScores = [
      ...rows.map(december),
      ...rows.map(january),
      // December: in office, leave from the 28th of November on — 4 of 31
      // days measured, below the half-month floor.
      december({ ...hubertz, areaInputs: gov(27 / 31) }),
      january({ ...hubertz, areaInputs: gov(1) }),
    ]
    fixture.governmentOffices = [{ ...minister }]
    return fixture
  }

  test("is excused: no areas, no rank, off the boards and out of the rising diff", async () => {
    const { ctx, tables } = writableCtx(monthFixture())
    await finalise(ctx, { wahlperiode: WP, month: "2025-12" })
    await finalise(ctx, { wahlperiode: WP, month: "2026-01" })
    const rows = tables.activityScores as Array<
      Stored & { month: string | null; areaScores: Stored["areaScores"] & { excused?: boolean } }
    >
    const jan = rows.find((r) => r.mpInternalId === "hubertz" && r.month === "2026-01")
    expect(jan?.areaScores.excused).toBe(true)
    expect(jan?.areaScores.areas).toEqual([])
    expect(jan?.areaScores.rank).toBeNull()
    expect(jan?.areaScores.office).toBe("government")
    // Never the backbench formula for days in office.
    expect(jan?.areaScores.areas.map((a) => a.area)).not.toContain("committee")

    // December: scored on the government formula, but four measured days are
    // below the floor, so no exact rank.
    const dec = rows.find((r) => r.mpInternalId === "hubertz" && r.month === "2025-12")
    expect(dec?.areaScores.government).toBeDefined()
    expect(dec?.areaScores.rank).toBeNull()

    tables.dissentTallies = []
    const metric = handlerOf<
      object,
      { rows: Array<{ mpInternalId: string }>; lowExposure: number }
    >(getMetricRankings)
    for (const month of ["2025-12", "2026-01"]) {
      const board = await metric(ctx, { wahlperiode: WP, month, metric: "totalScore" })
      expect(board.rows.map((r) => r.mpInternalId)).not.toContain("hubertz")
      expect(board.lowExposure).toBe(1)
    }

    // February back in office: the excused January is no zero to rise from.
    for (const row of rows.filter((r) => r.month === "2026-01")) {
      rows.push({ ...row, _id: `${row._id}-feb`, month: "2026-02" })
    }
    const feb = rows.find((r) => r.mpInternalId === "hubertz" && r.month === "2026-02") as Row
    feb.areaInputs = {
      ...(feb.areaInputs as AreaInputs),
      government: {
        ...((feb.areaInputs as AreaInputs).government as object),
        leaveMonths: 0,
        speakWords: 9000,
      },
    }
    await finalise(ctx, { wahlperiode: WP, month: "2026-02" })
    const rising = handlerOf<
      object,
      { rows: Array<{ mpInternalId: string }>; notComparable: number }
    >(getRisingRankings)
    const board = await rising(ctx, { wahlperiode: WP, month: "2026-02", previousMonth: "2026-01" })
    expect(board.rows.map((r) => r.mpInternalId)).not.toContain("hubertz")
    expect(board.notComparable).toBe(1)

    // The trend chart names the month rather than drawing an unexplained 0.
    const trend = handlerOf<object, Array<{ month: string; excused: boolean }>>(
      getMonthlyScoresByMP,
    )
    tables.voteRecords = []
    const points = await trend(ctx, { mpInternalId: "hubertz", wahlperiode: WP })
    expect(points.find((p) => p.month === "2026-01")?.excused).toBe(true)
    expect(points.find((p) => p.month === "2026-02")?.excused).toBe(false)
  })
})
