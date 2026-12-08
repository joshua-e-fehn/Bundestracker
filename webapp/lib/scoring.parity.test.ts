import { describe, expect, test } from "bun:test"
import fixture from "./__fixtures__/wp21-v4.json"
import {
  type AreaInputs,
  CHAIR_CREDIT,
  DEFAULT_AREA_WEIGHTS,
  daysInOffice,
  elapsedDaysInMonth,
  finaliseAreaScores,
  initiativeCredit,
  initiativeReliability,
  isDelivered,
  isFullCommitteeChair,
  isRapporteurship,
  isStatutoryLeave,
  pctAgainst,
  reweight,
  type ScoringMember,
  shrinkInitiatives,
  sortedAscending,
  spearman,
  spearmanBrown,
} from "./scoring"

/**
 * Parity with the research reference implementation (report-weights.md v4).
 *
 * Every expected number below was printed by the Python reference —
 * `weights-work/scripts/lib.py` `pct_against`, `f2_eval.py` `sb` /
 * `kelley_parts`, `v4_lib.py` `composite` — not derived from this module.
 * The WP21 fixture is the v4 backbench reference (572 MPs) as `AreaInputs`.
 */

describe("pctAgainst (lib.py pct_against)", () => {
  test("mid-rank with ties, below and above the range", () => {
    const ref = sortedAscending([0, 0, 1, 2, 2, 2, 5])
    const got = [0, 1, 2, 3, 5, 6, -1].map((v) => pctAgainst(ref, v))
    const want = [
      14.285714285714285, 35.714285714285715, 64.28571428571429, 85.71428571428571,
      92.85714285714286, 100, 0,
    ]
    for (const [i, value] of got.entries()) expect(value).toBeCloseTo(want[i], 12)
  })

  test("everyone tied sits at 50, not at an end", () => {
    expect(pctAgainst([3, 3, 3], 3)).toBe(50)
  })
})

describe("Spearman–Brown (f2_eval.py sb)", () => {
  test("ρ and its full-length correction", () => {
    const rho = spearman([1, 2, 3, 4, 5, 6], [2, 1, 4, 3, 6, 5])
    expect(rho).toBeCloseTo(0.8285714285714287, 12)
    expect(spearmanBrown(rho)).toBeCloseTo(0.9062500000000001, 12)
  })

  test("ties use average ranks", () => {
    expect(spearman([1, 1, 2, 3], [3, 1, 2, 2])).toBeCloseTo(0, 12)
  })

  test("negative and undefined ρ clip to 0", () => {
    expect(spearmanBrown(-0.4)).toBe(0)
    expect(spearmanBrown(Number.NaN)).toBe(0)
    expect(spearman([1, 1, 1, 1], [1, 2, 3, 4])).toBeNaN()
  })
})

describe("shrinkInitiatives (f2_eval.py kelley_parts)", () => {
  // M rows = speak, committee, init, vote percentiles; two Fraktionen.
  const M = [
    [10, 20, 30, 40],
    [60, 50, 70, 80],
    [90, 80, 20, 100],
    [30, 40, 90, 50],
    [50, 60, 40, 70],
  ]
  const fraktion = ["A", "A", "A", "B", "B"]
  const reliability = new Map([
    ["A", 0.3],
    ["B", 0.9],
  ])
  const m = M.map(([s, c, , v]) => (35 * s + 40 * c + 5 * v) / 80)

  test("b and init* match the reference", () => {
    const { slope, values } = shrinkInitiatives(
      M.map((row, i) => ({
        id: String(i),
        fraktion: fraktion[i],
        inReference: true,
        m: m[i],
        init: row[2],
      })),
      reliability,
    )
    expect(m).toEqual([16.875, 56.25, 85.625, 36.25, 56.25])
    expect(slope).toBeCloseTo(-0.5683824171982872, 12)
    const want = [
      58.33981473389845, 54.67377435987066, 27.98641090623088, 86.56838241719828,
      40.431617582801714,
    ]
    for (let i = 0; i < 5; i++) expect(values.get(String(i)) as number).toBeCloseTo(want[i], 10)
    const composite = M.map(
      ([s, c, , v], i) => (35 * s + 40 * c + 20 * (values.get(String(i)) as number) + 5 * v) / 100,
    )
    expect(composite[2]).toBeCloseTo(74.09728218124617, 10)
  })

  test("a frozen b is reused, not re-estimated", () => {
    const { slope } = shrinkInitiatives(
      [{ id: "x", fraktion: "A", inReference: true, m: 10, init: 90 }],
      reliability,
      0.25,
    )
    expect(slope).toBe(0.25)
  })
})

// --- the WP21 parity run ----------------------------------------------------

type Row = (string | number)[]
const columns = fixture.columns as string[]
const col = (name: string) => columns.indexOf(name)

function members(withFragestunde: boolean): ScoringMember[] {
  return (fixture.rows as Row[]).map((row) => {
    const inputs: AreaInputs = {
      months: row[col("months")] as number,
      speakWords: row[col(withFragestunde ? "wordsWithFragestunde" : "wordsDelivered")] as number,
      rapporteurships: row[col("rapporteurships")] as number,
      chair: row[col("chair")] === 1,
      initCredit: row[col("initCredit")] as number,
      initOdd: row[col("initOdd")] as number,
      initEven: row[col("initEven")] as number,
      monthsOdd: row[col("monthsOdd")] as number,
      monthsEven: row[col("monthsEven")] as number,
      votesCast: row[col("votesCast")] as number,
      votesEligible: row[col("votesEligible")] as number,
    }
    return {
      id: row[col("id")] as string,
      fraktion: row[col("fraktion")] as string,
      inputs,
      inReference: true,
      office: null,
      ranked: true,
    }
  })
}

const bloc = new Map((fixture.rows as Row[]).map((row) => [row[col("id")], row[col("bloc")]]))

/** opp ÷ gov mean and coalition share of the top and bottom decile, as
 * `f2_eval.py` `shares` computes them (stable sort, decile = round(n/10)). */
function fairness(scores: ReadonlyArray<{ id: string; score: number }>) {
  const opp = scores.filter((s) => bloc.get(s.id) === "opp")
  const gov = scores.filter((s) => bloc.get(s.id) === "gov")
  const mean = (xs: ReadonlyArray<{ score: number }>) =>
    xs.reduce((a, x) => a + x.score, 0) / xs.length
  const ordered = [...scores].sort((a, b) => b.score - a.score)
  const decile = Math.round(scores.length / 10)
  const govShare = (xs: ReadonlyArray<{ id: string }>) =>
    xs.filter((s) => bloc.get(s.id) === "gov").length / xs.length
  return {
    oppGov: mean(opp) / mean(gov),
    top10: govShare(ordered.slice(0, decile)),
    bottom10: govShare(ordered.slice(-decile)),
  }
}

describe("WP21 parity with report v4 (572 backbenchers)", () => {
  for (const [label, withFs, chair, scoreCol] of [
    ["v4 main table: delivered words, no chair credit", false, 0, "scoreDelivered"],
    ["production construction: + Fragestunde, chair credit", true, CHAIR_CREDIT, "scoreChairFs"],
  ] as const) {
    test(label, () => {
      const key = scoreCol === "scoreDelivered" ? "cc0_delivered" : "cc_fs"
      const expected = (fixture.expected as Record<string, (typeof fixture.expected)["cc_fs"]>)[key]
      const { scores, parameters } = finaliseAreaScores(members(withFs), {
        chairCredit: chair === 0 ? 0 : fixture.chairCredit,
      })

      for (const [fraktion, r] of Object.entries(expected.reliability)) {
        expect(parameters.reliability[fraktion]).toBeCloseTo(r, 10)
      }
      expect(parameters.slope).toBeCloseTo(expected.slope, 10)

      const want = new Map(
        (fixture.rows as Row[]).map((row) => [row[col("id")], row[col(scoreCol)]]),
      )
      let worst = 0
      for (const s of scores)
        worst = Math.max(worst, Math.abs(s.score - (want.get(s.id) as number)))
      expect(worst).toBeLessThan(1e-8)

      const f = fairness(scores)
      expect(f.oppGov).toBeCloseTo(expected.oppGov, 10)
      expect(f.top10).toBeCloseTo(expected.top10, 10)
      expect(f.bottom10).toBeCloseTo(expected.bottom10, 10)
    })
  }

  test("report §0 headline: opp ÷ gov 0.97, coalition 49 % / 42 % of the deciles", () => {
    const { scores } = finaliseAreaScores(members(false), { chairCredit: 0 })
    const f = fairness(scores)
    expect(f.oppGov.toFixed(2)).toBe("0.97")
    expect(Math.round(f.top10 * 100)).toBe(49)
    expect(Math.round(f.bottom10 * 100)).toBe(42)
  })

  test("ranks are exact competition ranks over the ranked members", () => {
    const { scores } = finaliseAreaScores(members(true))
    const ranks = scores.map((s) => s.rank as number).sort((a, b) => a - b)
    expect(ranks[0]).toBe(1)
    expect(Math.max(...ranks)).toBeLessThanOrEqual(572)
    const byRank = [...scores].sort((a, b) => (a.rank as number) - (b.rank as number))
    for (let i = 1; i < byRank.length; i++) {
      expect(byRank[i].totalScore).toBeLessThanOrEqual(byRank[i - 1].totalScore)
    }
  })

  test("custom weights reuse the stored init* exactly", () => {
    const { scores } = finaliseAreaScores(members(true))
    for (const s of scores.slice(0, 20)) {
      expect(reweight(s.areas, DEFAULT_AREA_WEIGHTS)).toBe(s.totalScore)
    }
    const s = scores[0]
    const speakOnly = reweight(s.areas, { speaking: 1, committee: 0, initiatives: 0, voting: 0 })
    expect(speakOnly).toBe(
      Math.round((s.areas.find((a) => a.area === "speaking")?.percentile ?? 0) * 100) / 100,
    )
  })
})

// --- construction rules ------------------------------------------------------

describe("raw inputs", () => {
  test("initiative credit: 1/N documents, Frage 1, Zusatzfrage and Berichterstattung 0", () => {
    expect(initiativeCredit({ aktivitaetsart: "Kleine Anfrage", signerCount: 4 })).toBe(0.25)
    expect(initiativeCredit({ aktivitaetsart: "Gesetzentwurf" })).toBe(1)
    expect(initiativeCredit({ aktivitaetsart: "Antrag", signerCount: 0 })).toBe(1)
    expect(initiativeCredit({ aktivitaetsart: "Frage", signerCount: 200 })).toBe(1)
    expect(initiativeCredit({ aktivitaetsart: "Zusatzfrage" })).toBe(0)
    expect(initiativeCredit({ aktivitaetsart: "Berichterstattung" })).toBe(0)
    expect(initiativeCredit({ aktivitaetsart: "Antwort" })).toBe(0)
    expect(initiativeCredit({ aktivitaetsart: "Antrag", chamber: "BR" })).toBe(0)
  })

  test("rapporteurships are Bundestag Berichterstattung only", () => {
    expect(isRapporteurship({ aktivitaetsart: "Berichterstattung" })).toBe(true)
    expect(isRapporteurship({ aktivitaetsart: "Berichterstattung", chamber: "BR" })).toBe(false)
    expect(isRapporteurship({ aktivitaetsart: "Bericht" })).toBe(false)
  })

  test("speech rows without the ENG-364 flag count as delivered", () => {
    expect(isDelivered({})).toBe(true)
    expect(isDelivered({ zuProtokoll: false })).toBe(true)
    expect(isDelivered({ zuProtokoll: true })).toBe(false)
  })

  test("statutory leave is read from the ballot remark", () => {
    expect(isStatutoryLeave("gesetzlicher Mutterschutz")).toBe(true)
    expect(isStatutoryLeave("Mutterschutz")).toBe(true)
    expect(isStatutoryLeave("Geburt eines Kindes")).toBe(true)
    expect(isStatutoryLeave(null)).toBe(false)
    expect(isStatutoryLeave("krank")).toBe(false)
  })

  test("only full-committee chairs earn the chair credit", () => {
    expect(
      isFullCommitteeChair({ committeeName: "Haushaltsausschuss", role: "Vorsitzender" }),
    ).toBe(true)
    expect(
      isFullCommitteeChair({
        committeeName: "Haushaltsausschuss",
        role: "Stellvertretende Vorsitzende",
      }),
    ).toBe(false)
    expect(isFullCommitteeChair({ committeeName: "Innenausschuss", role: "Obmann" })).toBe(false)
    expect(
      isFullCommitteeChair({ committeeName: "Rechnungsprüfungsausschuss", role: "Vorsitzende" }),
    ).toBe(false)
    expect(isFullCommitteeChair({ committeeName: "UA Europarecht", role: "Vorsitzender" })).toBe(
      false,
    )
  })

  test("a month's exposure counts the days it has had", () => {
    expect(elapsedDaysInMonth("2026-12", "2026-12-08")).toBe(8)
    expect(elapsedDaysInMonth("2026-11", "2026-12-08")).toBe(30)
    expect(elapsedDaysInMonth("2027-01", "2026-12-08")).toBe(0)
    expect(elapsedDaysInMonth("2024-02", "2026-12-08")).toBe(29)
  })

  test("days in office: end exclusive, open to asOf, split by calendar month parity", () => {
    const span = { start: "2025-03-25", end: null }
    const whole = daysInOffice(span, "1949-01-01", "2999-12-31", "2025-05-10")
    // Mar 25–31 (7, odd) + Apr (30, even) + May 1–10 (10, odd)
    expect(whole).toEqual({ days: 47, odd: 17, even: 30 })
    expect(
      daysInOffice(
        { start: "2025-03-25", end: "2025-04-01" },
        "2025-03-01",
        "2025-04-30",
        "2026-01-01",
      ),
    ).toEqual({
      days: 7,
      odd: 7,
      even: 0,
    })
    expect(daysInOffice(null, "2025-01-01", "2025-12-31", "2026-01-01").days).toBe(0)
  })

  test("reliability needs more than three members with time in both halves", () => {
    const base: AreaInputs = {
      months: 10,
      speakWords: 0,
      rapporteurships: 0,
      chair: false,
      initCredit: 0,
      initOdd: 1,
      initEven: 1,
      monthsOdd: 5,
      monthsEven: 5,
      votesCast: 0,
      votesEligible: 0,
    }
    const three = [1, 2, 3].map((i) => ({
      fraktion: "X",
      inputs: { ...base, initOdd: i, initEven: i },
    }))
    expect(initiativeReliability(three).get("X")).toBe(0)
    const four = [...three, { fraktion: "X", inputs: { ...base, initOdd: 4, initEven: 4 } }]
    expect(initiativeReliability(four).get("X")).toBe(1)
  })
})

describe("members outside the reference", () => {
  test("an empty reference scores nobody rather than writing NaN", () => {
    const lone = { ...members(true)[0], inReference: false }
    const { scores } = finaliseAreaScores([lone])
    expect(scores[0].totalScore).toBe(0)
    expect(scores[0].areas).toEqual([])
    expect(scores[0].rank).toBeNull()
  })

  test("are scored against it without moving anyone else", () => {
    const base = members(true)
    const before = finaliseAreaScores(base).scores
    const outsider: ScoringMember = {
      ...base[0],
      id: "office-holder",
      inReference: false,
      office: "government",
      ranked: false,
    }
    const after = finaliseAreaScores([...base, outsider]).scores
    for (let i = 0; i < before.length; i++) expect(after[i].score).toBe(before[i].score)
    const scored = after.at(-1)
    expect(scored?.rank).toBeNull()
    expect(scored?.score).toBe(before[0].score)
  })

  test("a fraktionslos member gets no initiatives area and keeps the other weights", () => {
    const base = members(true)
    const lone: ScoringMember = {
      ...base[0],
      id: "lone",
      fraktion: "Fraktionslos",
      inReference: false,
    }
    const result = finaliseAreaScores([...base, lone]).scores.at(-1)
    expect(result?.areas.map((a) => a.area)).toEqual(["speaking", "committee", "voting"])
    expect(result?.initiatives).toBeNull()
  })
})
