import { describe, expect, test } from "bun:test"
import fixture from "./__fixtures__/wp21-government.json"
import {
  blendAreas,
  dominantOffice,
  executiveSpans,
  finaliseMemberScores,
  type GovernmentInputs,
  governmentActivity,
  governmentFormation,
  inSpans,
  intersectSpans,
  isGovernmentDeclaration,
  leaveSpans,
  type OfficeRecord,
  rankingExposure,
  tierFor,
} from "./government-score"
import {
  type AreaInputs,
  DEFAULT_AREA_WEIGHTS,
  GOVERNMENT_AREA,
  reweight,
  type ScoringMember,
  totalOf,
} from "./scoring"

/**
 * "Regierungsarbeit im Parlament" (ENG-370) against the research it comes
 * from: report-government.md §4.3–4.4, scripts 09–12. The fixture holds the 51
 * Stammdaten WP21 office holders as the research measured them, and the 575
 * sitting backbenchers' speaking and vote rates the percentiles are taken
 * against; `expectedRole` is `F_role_raw` as script 12 prints it.
 */

type Row = (string | number)[]
const col = (name: string) => fixture.columns.indexOf(name)

function bench(months: number, votesCast: number, votesEligible: number): AreaInputs {
  return {
    months,
    speakWords: 0,
    rapporteurships: 0,
    chair: false,
    initCredit: 0,
    initOdd: 0,
    initEven: 0,
    monthsOdd: months / 2,
    monthsEven: months / 2,
    votesCast,
    votesEligible,
  }
}

function office(kind: string, ministry: string | null, start = "2025-05-06"): OfficeRecord {
  return { kind, title: kind, ministry, startDate: start, endDate: null }
}

function govInputs(over: Partial<GovernmentInputs> = {}): GovernmentInputs {
  return {
    officeMonths: 19,
    leaveMonths: 0,
    speakWords: 0,
    answers: 0,
    befragungen: 0,
    declarations: 0,
    bundesrat: 0,
    votesCast: 1,
    votesEligible: 1,
    backbench: null,
    ...over,
  }
}

/** The research cohort as `finaliseMemberScores` members: the backbench
 * reference carries only the voting rate the office holders are compared to. */
function researchMembers() {
  const members: Array<ScoringMember & { government?: ReturnType<typeof governmentOf> }> =
    fixture.backbench.voteRate.map((rate, i) => ({
      id: `bb-${i}`,
      fraktion: "X",
      inReference: true,
      office: null,
      ranked: true,
      inputs: { ...bench(20, rate, 1), speakWords: fixture.backbench.speakPerMonth[i] * 20 },
    }))
  for (const row of fixture.rows as Row[]) {
    const months = row[col("officeMonths")] as number
    members.push({
      id: row[col("id")] as string,
      fraktion: "X",
      inReference: false,
      office: "government",
      ranked: true,
      inputs: bench(months, row[col("voteRate")] as number, 1),
      government: governmentOf(row, months),
    })
  }
  return members
}

function governmentOf(row: Row, months: number) {
  return {
    office: office(row[col("kind")] as string, row[col("ministry")] as string),
    inputs: govInputs({
      officeMonths: months,
      speakWords: row[col("speakWords")] as number,
      answers: row[col("answers")] as number,
      befragungen: row[col("befragungen")] as number,
      declarations: row[col("declarations")] as number,
      bundesrat: row[col("bundesrat")] as number,
      votesCast: row[col("voteRate")] as number,
    }),
  }
}

const mean = (xs: number[]) => xs.reduce((a, x) => a + x, 0) / xs.length

describe("WP21 parity with report-government.md §4.4 (F_role_raw)", () => {
  const { scores } = finaliseMemberScores(researchMembers(), { minExposure: 6 })
  const byId = new Map(scores.map((s) => [s.id, s]))
  const rows = fixture.rows as Row[]
  const cohort = (pred: (kind: string) => boolean) =>
    rows.filter((r) => pred(r[col("kind")] as string))
  const cabinet = (k: string) => k === "bundeskanzler" || k === "bundesminister"

  test("every office holder within rounding of the research score", () => {
    let worst = 0
    for (const row of rows) {
      const got = byId.get(row[col("id")] as string)?.score as number
      worst = Math.max(worst, Math.abs(got - (row[col("expectedRole")] as number)))
    }
    // The research rounds every score to one decimal.
    expect(worst).toBeLessThanOrEqual(0.05 + 1e-9)
  })

  test("cohort means: all 48.6, Kabinett 47.4, PStS 51.4, Staatsminister 39.1", () => {
    const meanOf = (subset: Row[]) =>
      mean(subset.map((r) => byId.get(r[col("id")] as string)?.score as number))
    expect(meanOf(rows)).toBeCloseTo(48.6, 1)
    expect(meanOf(cohort(cabinet))).toBeCloseTo(47.4, 1)
    expect(meanOf(cohort((k) => k === "parlamentarischer_staatssekretaer"))).toBeCloseTo(51.4, 1)
    expect(meanOf(cohort((k) => k === "staatsminister"))).toBeCloseTo(39.1, 1)
    // Against the backbench baseline of 50.0 (sd 18.1) — not 23.7, the
    // backbench formula's office-holder mean (report model M0).
    expect(fixture.backbench.mean).toBe(50)
  })

  test("the delegate tier is labelled and gets a neutral answers sub-area", () => {
    const delegates = scores.filter((s) => s.government?.tier === "delegate")
    expect(delegates).toHaveLength(2) // Pawlik (BMAS), Kaiser (BMF)
    for (const s of delegates) {
      expect(s.government?.limitedData).toBe(true)
      expect(s.government?.parts[0].percentile).toBe(50)
    }
  })

  test("office holders are ranked with everyone, and no backbench score moved", () => {
    const { scores: withoutGov } = finaliseMemberScores(
      researchMembers().filter((m) => m.office === null),
      { minExposure: 6 },
    )
    for (const s of withoutGov) expect(byId.get(s.id)?.score).toBe(s.score)
    expect(scores.every((s) => s.rank !== null)).toBe(true)
  })

  test("default weights reproduce the stored total; custom weights scale the role weights", () => {
    for (const s of scores.slice(-51)) {
      expect(reweight(s.areas, DEFAULT_AREA_WEIGHTS)).toBe(s.totalScore)
    }
    const merz = byId.get("bt-11002666") ?? scores.at(-1)
    const areas = merz?.areas ?? []
    expect(areas.map((a) => a.area)).toContain(GOVERNMENT_AREA)
    const speakOnly = reweight(areas, { speaking: 1, committee: 0, initiatives: 0, voting: 0 })
    expect(speakOnly).toBe(
      Math.round((areas.find((a) => a.area === "speaking")?.percentile ?? 0) * 100) / 100,
    )
  })
})

describe("tiers", () => {
  test("cabinet, answering PStS / AA / BKAmt Staatsminister, delegate Beauftragte", () => {
    expect(tierFor("bundeskanzler", "Bundeskanzleramt")).toBe("cabinet")
    expect(tierFor("bundesminister", "Bundesministerium der Finanzen")).toBe("cabinet")
    expect(tierFor("parlamentarischer_staatssekretaer", "Bundesministerium der Finanzen")).toBe(
      "answering",
    )
    expect(tierFor("staatsminister", "Auswärtiges Amt")).toBe("answering")
    expect(tierFor("staatsminister", "Bundeskanzleramt")).toBe("answering")
    expect(tierFor("staatsminister", "Bundesministerium der Finanzen")).toBe("delegate")
    expect(tierFor("staatsminister", null)).toBe("delegate")
  })
})

describe("what counts", () => {
  test("answers, Befragung, Regierungserklärungen, Bundesrat speeches — nothing ministry-level", () => {
    expect(governmentActivity({ aktivitaetsart: "Antwort" })).toBe("answer")
    expect(
      governmentActivity({ aktivitaetsart: "Einleitende Ausführungen und Beantwortung" }),
    ).toBe("befragung")
    expect(
      governmentActivity({
        aktivitaetsart: "Rede",
        description: "Regierungserklärung zum Europäischen Rat am 18./19. Juni 2026",
      }),
    ).toBe("declaration")
    expect(governmentActivity({ aktivitaetsart: "Rede", description: "Regierungsprogramm" })).toBe(
      "declaration",
    )
    expect(
      governmentActivity({ aktivitaetsart: "Rede", description: "Haushaltsgesetz 2026" }),
    ).toBe(null)
    expect(governmentActivity({ aktivitaetsart: "Rede", chamber: "BR" })).toBe("bundesrat")
    expect(
      governmentActivity({ aktivitaetsart: "Rede (zu Protokoll gegeben)", chamber: "BR" }),
    ).toBe("bundesrat")
    expect(governmentActivity({ aktivitaetsart: "Berichterstattung", chamber: "BR" })).toBe(null)
    // A ministry's bills and Kleine Anfrage answers carry no person: never here.
    expect(governmentActivity({ aktivitaetsart: "Gesetzentwurf" })).toBe(null)
    expect(governmentActivity({ aktivitaetsart: "Kleine Anfrage" })).toBe(null)
    expect(governmentActivity({ aktivitaetsart: "Frage" })).toBe(null)
  })

  test("a Regierungserklärung is matched by the procedure title, case-folded", () => {
    expect(
      isGovernmentDeclaration("Entschließungsantrag zur Regierungserklärung zum NATO-Gipfel"),
    ).toBe(true)
    expect(isGovernmentDeclaration(null)).toBe(false)
    expect(isGovernmentDeclaration("Regierungsprogrammdebatte")).toBe(false)
  })
})

describe("office spans", () => {
  const mandate = { start: "2025-03-25", end: null }

  test("a same-day portfolio swap is one unbroken span; the Präsidium is not executive", () => {
    const spans = executiveSpans(
      [
        { ...office("bundesminister", "BMG"), endDate: "2026-07-29" },
        office("bundesminister", "Bundeskanzleramt", "2026-07-29"),
        office("praesidium_vizepraesident", null, "2025-03-25"),
      ],
      mandate,
    )
    expect(spans).toEqual([{ start: "2025-05-06", end: null }])
  })

  test("end dates are exclusive and open spans run to asOf", () => {
    const spans = [{ start: "2025-05-06", end: "2026-07-29" }]
    expect(inSpans(spans, "2026-07-28", "2026-12-08")).toBe(true)
    expect(inSpans(spans, "2026-07-29", "2026-12-08")).toBe(false)
    expect(inSpans([{ start: "2026-07-29", end: null }], "2026-12-09", "2026-12-08")).toBe(false)
  })

  test("the office held longest in the window decides the tier", () => {
    const amthor = [
      { ...office("parlamentarischer_staatssekretaer", "BMDS"), endDate: "2026-07-29" },
      office("staatsminister", "Bundeskanzleramt", "2026-07-29"),
    ]
    expect(dominantOffice(amthor, mandate, "1949-01-01", "2999-12-31", "2026-12-08")?.kind).toBe(
      "parlamentarischer_staatssekretaer",
    )
    expect(dominantOffice(amthor, mandate, "2026-11-01", "2026-11-30", "2026-12-08")?.kind).toBe(
      "staatsminister",
    )
    expect(dominantOffice([], mandate, "2026-11-01", "2026-11-30", "2026-12-08")).toBeNull()
  })

  test("the government formed on its first appointment", () => {
    expect(
      governmentFormation([
        office("praesidium_praesident", null, "2025-03-25"),
        office("bundesminister", "AA", "2025-05-06"),
        office("bundesminister", "BMV", "2026-07-29"),
      ]),
    ).toBe("2025-05-06")
    expect(governmentFormation([office("praesidium_praesident", null, "2025-03-25")])).toBeNull()
  })
})

describe("statutory leave", () => {
  test("excused ballots within 45 days form one span, first to last ballot", () => {
    // Gaps: 43 days, 40 days (one leave), then 112 days (a second one).
    const spans = leaveSpans(["2026-02-19", "2025-11-28", "2026-01-10", "2026-06-25"])
    expect(spans).toEqual([
      { start: "2025-11-28", end: "2026-02-20" },
      { start: "2026-06-25", end: "2026-06-26" },
    ])
    expect(intersectSpans(spans, [{ start: "2026-01-01", end: null }]).map((s) => s.start)).toEqual(
      ["2026-01-01", "2026-06-25"],
    )
  })

  test("leave months come off the rate denominators", () => {
    const base = finaliseMemberScores(
      [
        ...peers(),
        govMember("a", govInputs({ answers: 100 })),
        govMember("b", govInputs({ answers: 100, leaveMonths: 3 })),
      ],
      { minExposure: 6 },
    )
    const a = base.scores.find((s) => s.id === "a")
    const b = base.scores.find((s) => s.id === "b")
    expect(b?.government?.parts[0].raw).toBeCloseTo(100 / 16, 10)
    expect(a?.government?.parts[0].raw).toBeCloseTo(100 / 19, 10)
  })

  // Hubertz, January 2026: every day of the month in office and on leave
  // (excused ballots 2025-11-28 … 2026-03-05). The days in office must never be
  // scored by the backbench formula, nor ranked as a zero.
  test("a month entirely on leave in office is excused: no areas, no rank", () => {
    const onLeave = govMember(
      "hubertz",
      govInputs({ officeMonths: 1, leaveMonths: 1 }),
      "bundesminister",
    )
    const { scores } = finaliseMemberScores(
      [
        ...peers(),
        govMember("other", govInputs({ officeMonths: 1, speakWords: 3000 }), "bundesminister"),
        onLeave,
      ],
      { minExposure: 0.5 },
    )
    const h = scores.find((s) => s.id === "hubertz")
    expect(h?.excused).toBe(true)
    expect(h?.areas).toEqual([])
    expect(h?.government).toBeNull()
    expect(h?.rank).toBeNull()
    expect(h?.totalScore).toBe(0)
    // Everyone else is still ranked from 1, around the hole.
    expect(scores.filter((s) => s.rank !== null)).toHaveLength(11)
  })

  test("an empty reference ranks nobody — no exact rank for a placeholder zero", () => {
    // No backbench reference in the window: no backbencher has a percentile.
    // Before the fix the final ranking numbered their zeros 1…10 anyway.
    const nobodyInReference = peers().map((m) => ({ ...m, inReference: false }))
    const { scores, parameters } = finaliseMemberScores(
      [
        ...nobodyInReference,
        govMember("minister", govInputs({ officeMonths: 1 }), "bundesminister"),
      ],
      { minExposure: 0.5 },
    )
    expect(parameters.referenceSize).toBe(0)
    const backbench = scores.filter((s) => s.id.startsWith("bb-"))
    expect(backbench).toHaveLength(10)
    for (const score of backbench) {
      expect(score.areas).toEqual([])
      expect(score.rank).toBeNull()
    }
    // Whoever is ranked has a computed score behind the rank.
    for (const score of scores) {
      if (score.rank !== null) expect(score.areas.length).toBeGreaterThan(0)
    }
  })

  test("leave covering the office part of a window scores the backbench stretch only", () => {
    const backbench = { ...bench(0.4, 9, 10), speakWords: 4000, rapporteurships: 1 }
    const { scores } = finaliseMemberScores(
      [
        ...peers(),
        govMember("left", govInputs({ officeMonths: 0.6, leaveMonths: 0.6, backbench })),
      ],
      { minExposure: 0.5 },
    )
    const left = scores.find((s) => s.id === "left")
    expect(left?.excused).toBe(false)
    expect(left?.government).toBeNull()
    expect(left?.areas.map((a) => a.area)).toContain("committee")
  })

  test("the rank floor is judged on exposure net of leave, not on the mandate", () => {
    // Pawlik, June 2026: in office all month, on leave until the 25th.
    const june = govInputs({ officeMonths: 1, leaveMonths: 25 / 30 })
    expect(rankingExposure(bench(1, 1, 1), june)).toBeCloseTo(5 / 30, 10)
    expect(rankingExposure(bench(1, 1, 1), null)).toBe(1)
    const withBench = govInputs({
      officeMonths: 0.4,
      leaveMonths: 0.1,
      backbench: bench(0.6, 1, 1),
    })
    expect(rankingExposure(bench(1, 1, 1), withBench)).toBeCloseTo(0.9, 10)
  })
})

function peers(): ScoringMember[] {
  return Array.from({ length: 10 }, (_, i) => ({
    id: `bb-${i}`,
    fraktion: "X",
    inReference: true,
    office: null,
    ranked: true,
    inputs: { ...bench(20, 90 + i, 100), speakWords: 1000 * (i + 1), rapporteurships: i },
  }))
}

function govMember(
  id: string,
  inputs: GovernmentInputs,
  kind = "parlamentarischer_staatssekretaer",
  ministry = "BMF",
): ScoringMember & { government: { office: OfficeRecord; inputs: GovernmentInputs } } {
  const months = inputs.officeMonths + (inputs.backbench?.months ?? 0)
  return {
    id,
    fraktion: "X",
    inReference: false,
    office: "government",
    ranked: true,
    inputs: bench(months, 1, 1),
    government: { office: office(kind, ministry), inputs },
  }
}

describe("mid-window office changes (report rule G5)", () => {
  test("the total is the tenure-weighted mean of government and backbench scores", () => {
    const backbench = { ...bench(5, 50, 100), speakWords: 20_000, rapporteurships: 3 }
    const { scores } = finaliseMemberScores(
      [
        ...peers(),
        govMember("full", govInputs({ answers: 100 })),
        govMember("part", govInputs({ officeMonths: 15, answers: 80, backbench })),
      ],
      { minExposure: 6 },
    )
    const part = scores.find((s) => s.id === "part")
    const g = part?.government
    expect(g?.share).toBeCloseTo(15 / 20, 12)
    expect(g?.backbenchScore).not.toBeNull()
    const blended = (g?.score as number) * 0.75 + (g?.backbenchScore as number) * 0.25
    expect(part?.score).toBeCloseTo(blended, 10)
    // The backbench months bring their own committee and initiatives areas.
    expect(part?.areas.map((a) => a.area).sort()).toEqual(
      ["committee", GOVERNMENT_AREA, "initiatives", "speaking", "voting"].sort(),
    )
  })

  test("blendAreas keeps totalOf linear in the two scores", () => {
    const a = [
      { area: "speaking", weight: 30, percentile: 80, raw: 1 },
      { area: GOVERNMENT_AREA, weight: 60, percentile: 40, raw: 2 },
      { area: "voting", weight: 10, percentile: 90, raw: 0.9 },
    ]
    const b = [
      { area: "speaking", weight: 35, percentile: 20, raw: 3 },
      { area: "committee", weight: 40, percentile: 60, raw: 4 },
      { area: "voting", weight: 5, percentile: 10, raw: 0.5 },
    ]
    expect(totalOf(blendAreas(a, 0.3, b, 0.7))).toBeCloseTo(0.3 * totalOf(a) + 0.7 * totalOf(b), 10)
  })

  test("a fortnight in office is scored against the pool without joining it", () => {
    const pool = [
      govMember("p1", govInputs({ answers: 50 })),
      govMember("p2", govInputs({ answers: 150 })),
    ]
    const before = finaliseMemberScores([...peers(), ...pool], { minExposure: 6 })
    const after = finaliseMemberScores(
      [...peers(), ...pool, govMember("new", govInputs({ officeMonths: 0.5, answers: 40 }))],
      { minExposure: 6 },
    )
    for (const id of ["p1", "p2"]) {
      expect(after.scores.find((s) => s.id === id)?.score).toBe(
        before.scores.find((s) => s.id === id)?.score,
      )
    }
  })
})
