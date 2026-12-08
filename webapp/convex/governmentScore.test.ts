import { describe, expect, test } from "bun:test"
import type { AreaInputs, GOVERNMENT_AREA } from "../lib/scoring"
import { finaliseScores, gatherPeriod, narrow } from "./activityScores"
import { handlerOf, recordingCtx } from "./lib/readRecorder.testing"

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

function writable(tables: Record<string, Row[]>) {
  const { ctx } = recordingCtx(tables)
  const db = ctx.db as unknown as Record<string, unknown>
  let next = 0
  db.patch = async (id: string, fields: Record<string, unknown>) => {
    for (const rows of Object.values(tables)) {
      const row = rows.find((r) => r._id === id)
      if (row) Object.assign(row, fields)
    }
  }
  db.insert = async (table: string, fields: Record<string, unknown>) => {
    tables[table] = tables[table] ?? []
    tables[table].push({ _id: `${table}-${next++}`, ...fields })
  }
  return { ctx, tables }
}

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
    const { ctx, tables } = writable(phase2Fixture())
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
    const { ctx: ctx2, tables: without } = writable(phase2Fixture())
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
