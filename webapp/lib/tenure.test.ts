import { describe, expect, test } from "bun:test"
import {
  coversWindow,
  DAYS_PER_MONTH,
  departedOn,
  fullDataBasis,
  hasDipIdentity,
  hasFullDataBasis,
  MIN_TENURE_DAYS,
  normalisedScore,
  peakSitting,
  periodRunning,
  rankedMandates,
  scoringWindow,
  sittingMandates,
  tenureDays,
  tenureMonths,
} from "./tenure"

/**
 * Tests for the tenure denominator.
 *
 * The failure mode here is the one lib/dissent.test.ts guards against in the
 * other direction: a rate computed over a denominator nobody checked. A member
 * with four days in office and one motion ranks first on a board built to be
 * fairer than the totals — and the page looks completely normal while doing it.
 *
 * The null-versus-zero distinction gets its own block. It is the difference
 * between "cannot be ranked" and "ranked last", and collapsing the two would
 * reintroduce the exact bias the normalised board exists to remove.
 */

const TODAY = "2026-07-28"

describe("tenureDays", () => {
  test("an open span counts to today — still serving", () => {
    // §6.2's open end. 2026-07-28 minus 2025-03-25, inclusive of both.
    expect(tenureDays({ start: "2025-03-25", end: null }, TODAY)).toBe(491)
  })

  test("a closed span counts to its end, not to today", () => {
    // The member left; their exposure stopped. Counting to today would shrink
    // a departed member's rate every day they are not there.
    expect(tenureDays({ start: "2025-03-25", end: "2025-06-25" }, TODAY)).toBe(93)
  })

  test("both endpoints are inclusive", () => {
    expect(tenureDays({ start: "2026-07-01", end: "2026-07-01" }, TODAY)).toBe(1)
    expect(tenureDays({ start: "2026-07-01", end: "2026-07-02" }, TODAY)).toBe(2)
  })

  test("a missing span is null, not zero", () => {
    expect(tenureDays(null, TODAY)).toBeNull()
    expect(tenureDays(undefined, TODAY)).toBeNull()
  })

  test("an unparseable date is null rather than a guess", () => {
    expect(tenureDays({ start: "25.03.2025", end: null }, TODAY)).toBeNull()
    expect(tenureDays({ start: "2025-03-25", end: "not a date" }, TODAY)).toBeNull()
    expect(tenureDays({ start: "2025-03-25", end: null }, "nonsense")).toBeNull()
  })

  test("a span ending before it starts is null, not negative", () => {
    // A source error. Null keeps it out of every ranking; a clamp to zero would
    // report it as "no exposure", which is a different claim.
    expect(tenureDays({ start: "2025-06-25", end: "2025-03-25" }, TODAY)).toBeNull()
  })

  test("a leap day inside the span is counted", () => {
    // 2028 is a leap year — the arithmetic is on epoch milliseconds, so this is
    // really checking that no calendar walk was introduced later.
    expect(tenureDays({ start: "2028-02-28", end: "2028-03-01" }, "2028-12-31")).toBe(3)
  })
})

describe("tenureMonths", () => {
  test("a 30-day month is the unit", () => {
    expect(tenureMonths({ start: "2026-01-01", end: "2026-01-30" }, TODAY)).toBe(1)
    expect(DAYS_PER_MONTH).toBe(30)
  })

  test("null propagates from tenureDays", () => {
    expect(tenureMonths(null, TODAY)).toBeNull()
  })
})

describe("normalisedScore", () => {
  test("divides the total by months in office", () => {
    // 300 points over 60 days = 2 months = 150 per month.
    expect(normalisedScore(300, { start: "2026-01-01", end: "2026-03-01" }, TODAY)).toBe(150)
  })

  test("the late-joiner case — the reason the board exists", () => {
    // Two members, one score each. The one who served half as long did the same
    // work in half the time, and only the normalised figure says so.
    const fullTerm = { start: "2025-03-25", end: null }
    const lateJoiner = { start: "2026-01-25", end: null }
    const full = normalisedScore(400, fullTerm, TODAY)
    const late = normalisedScore(400, lateJoiner, TODAY)
    expect(full).not.toBeNull()
    expect(late).not.toBeNull()
    expect(late as number).toBeGreaterThan(full as number)
  })

  test("a tenure below the floor is null, not a huge rate", () => {
    // ⚠ The guard that matters. Four days and one motion would otherwise be
    // 7.5 per month — the top of a board designed to correct for short service.
    expect(normalisedScore(1, { start: "2026-07-25", end: null }, TODAY)).toBeNull()
    expect(MIN_TENURE_DAYS).toBe(30)
  })

  test("exactly the floor is ranked", () => {
    // 30 days inclusive is 2026-06-29…2026-07-28.
    expect(normalisedScore(60, { start: "2026-06-29", end: null }, TODAY)).toBe(60)
  })

  test("an unknown tenure is null — not last place", () => {
    // The distinction the whole feature rests on: "cannot be ranked" is not
    // "scored nothing". A zero here would seat the member at the bottom of the
    // normalised board, which is the bias it exists to remove.
    expect(normalisedScore(500, null, TODAY)).toBeNull()
    expect(normalisedScore(500, undefined, TODAY)).toBeNull()
  })

  test("a zero total over a real tenure is zero, not null", () => {
    // The genuinely inactive long-serving member. This one *is* rankable, and
    // collapsing it into the null case would hide the board's true bottom.
    expect(normalisedScore(0, { start: "2025-03-25", end: null }, TODAY)).toBe(0)
  })

  test("a non-finite total is null rather than NaN", () => {
    // NaN sorts unpredictably and renders as "NaN" on the page — the same guard
    // `resolveWeights` puts on a custom weight.
    expect(normalisedScore(Number.NaN, { start: "2025-03-25", end: null }, TODAY)).toBeNull()
    expect(
      normalisedScore(Number.POSITIVE_INFINITY, { start: "2025-03-25", end: null }, TODAY),
    ).toBeNull()
  })

  test("rounds to two places, like computeScore", () => {
    // Sorted on, so an unrounded float orders two identical rates on the last
    // bit. 100 / (91/30) = 32.967...
    expect(normalisedScore(100, { start: "2026-01-01", end: "2026-04-01" }, TODAY)).toBe(32.97)
  })
})

// --- who the bottom of a board may name (ENG-318) --------------------------

/** WP21 as prod held it on 2026-12-04, reduced to the cases that matter: the
 * five members then on the home page's bottom board, a late successor, and a
 * full-term member. */
const WP21 = {
  full: { datesInOffice: { start: "2025-03-25", end: null }, dipPersonId: "8146" },
  // Left 2025-06-05 — Henning Otte's shape.
  left: { datesInOffice: { start: "2025-03-25", end: "2025-06-05" }, dipPersonId: "8226" },
  // Sworn in 2026-03-30 — David Mandrella's shape.
  late: { datesInOffice: { start: "2026-03-30", end: null }, dipPersonId: "8227" },
  // Full mandate, crosswalk never resolved — Gerhard Trabert's shape.
  noDip: { datesInOffice: { start: "2025-03-25", end: null }, dipPersonId: null },
}
const wp21Roster = Object.values(WP21)

describe("scoringWindow", () => {
  test("a running period opens at its earliest start and stays open", () => {
    expect(scoringWindow(wp21Roster.map((mp) => mp.datesInOffice))).toEqual({
      from: "2025-03-25",
      to: null,
    })
  })

  test("a closed period ends at its latest mandate end", () => {
    expect(
      scoringWindow([
        { start: "2021-10-26", end: "2025-03-25" },
        { start: "2024-01-26", end: "2025-03-25" },
        { start: "2021-10-26", end: "2024-01-25" },
      ]),
    ).toEqual({ from: "2021-10-26", to: "2025-03-25" })
  })

  test("a month is clamped to the period, so the constitutive month has members", () => {
    const spans = wp21Roster.map((mp) => mp.datesInOffice)
    expect(scoringWindow(spans, { from: "2025-03-01", to: "2025-03-31" })).toEqual({
      from: "2025-03-25",
      to: "2025-03-31",
    })
    expect(scoringWindow(spans, { from: "2026-06-01", to: "2026-06-30" })).toEqual({
      from: "2026-06-01",
      to: "2026-06-30",
    })
  })

  test("no usable span at all is no window", () => {
    expect(scoringWindow([null, undefined])).toBeNull()
  })
})

describe("coversWindow", () => {
  const running = { from: "2025-03-25", to: null }
  const closed = { from: "2021-10-26", to: "2025-03-25" }

  test("a full open mandate covers a running period", () => {
    expect(coversWindow(WP21.full.datesInOffice, running)).toBe(true)
  })

  test("a late start does not", () => {
    expect(coversWindow(WP21.late.datesInOffice, running)).toBe(false)
  })

  test("any end date fails a period still running — the member is ausgeschieden", () => {
    expect(coversWindow(WP21.left.datesInOffice, running)).toBe(false)
  })

  test("in a closed period, serving to its last day is a full mandate", () => {
    expect(coversWindow({ start: "2021-10-26", end: "2025-03-25" }, closed)).toBe(true)
    expect(coversWindow({ start: "2021-10-26", end: "2024-01-25" }, closed)).toBe(false)
  })

  test("a month is covered by anyone serving all of it, even if they left later", () => {
    const june = { from: "2025-06-01", to: "2025-06-30" }
    expect(coversWindow({ start: "2025-03-25", end: "2025-07-31" }, june)).toBe(true)
    expect(coversWindow(WP21.left.datesInOffice, june)).toBe(false)
  })

  test("no span covers nothing", () => {
    expect(coversWindow(null, running)).toBe(false)
  })
})

describe("hasDipIdentity", () => {
  test("a null id counts against a member only where the period has a crosswalk", () => {
    expect(hasDipIdentity({ dipPersonId: null }, true)).toBe(false)
    expect(hasDipIdentity({ dipPersonId: "1013" }, true)).toBe(true)
    // WP19/WP20 on prod: 0 of 700 rows carry the id, yet their scores carry
    // attributed motions — the crosswalk was never persisted there, so a null
    // is not this member's gap.
    expect(hasDipIdentity({ dipPersonId: null }, false)).toBe(true)
  })
})

describe("hasFullDataBasis / fullDataBasis", () => {
  test("WP21: only the full-term member with a DIP id may be named", () => {
    const eligible = fullDataBasis(wp21Roster, null)
    expect(wp21Roster.filter(eligible)).toEqual([WP21.full])
  })

  test("the identity rule keeps partial mandates and drops only the unresolved", () => {
    const eligible = fullDataBasis(wp21Roster, null, "identity")
    expect(wp21Roster.filter(eligible)).toEqual([WP21.full, WP21.left, WP21.late])
  })

  test("no window means nobody can be shown to have covered it", () => {
    expect(hasFullDataBasis(WP21.full, null, true)).toBe(false)
  })

  test("a period without a crosswalk is judged on the mandate span alone", () => {
    const wp20 = [
      { datesInOffice: { start: "2021-10-26", end: "2025-03-25" }, dipPersonId: null },
      { datesInOffice: { start: "2021-10-26", end: "2024-01-25" }, dipPersonId: null },
      { datesInOffice: { start: "2024-01-26", end: "2025-03-25" }, dipPersonId: null },
    ]
    expect(wp20.filter(fullDataBasis(wp20, null))).toEqual([wp20[0]])
  })
})

/**
 * Who holds a seat — the rule every seat count on the site goes through
 * (ENG-305). The arc, the per-group counts, the quorum and the headline used to
 * disagree by exactly the members who left mid-period.
 */
describe("sittingMandates", () => {
  const span = (id: string, start: string, end: string | null) => ({
    id,
    datesInOffice: { start, end },
  })
  const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort()

  test("a running period is the open mandates: departures out, successors in", () => {
    const rows = [
      span("stays", "2025-03-25", null),
      span("left", "2025-03-25", "2025-06-30"),
      span("successor", "2025-07-01", null),
    ]
    expect(ids(sittingMandates(rows))).toEqual(["stays", "successor"])
  })

  test("WP21's shape: 635 mandate rows are 630 seats", () => {
    const rows = [
      ...Array.from({ length: 625 }, (_, i) => span(`open-${i}`, "2025-03-25", null)),
      ...Array.from({ length: 5 }, (_, i) => span(`left-${i}`, "2025-03-25", "2026-01-31")),
      ...Array.from({ length: 5 }, (_, i) => span(`new-${i}`, "2026-02-01", null)),
    ]
    expect(rows).toHaveLength(635)
    expect(sittingMandates(rows)).toHaveLength(630)
  })

  test("an unknown span counts as serving", () => {
    const rows = [{ id: "unknown", datesInOffice: null }, span("left", "2025-03-25", "2025-06-30")]
    expect(ids(sittingMandates(rows))).toEqual(["unknown"])
  })

  test("a closed period is the chamber at its fullest, not empty", () => {
    // Every row carries the dissolution as its end, so "open" is nobody.
    const rows = [
      span("a", "2021-10-26", "2025-03-25"),
      span("b", "2021-10-26", "2023-06-30"),
      span("b2", "2023-07-01", "2025-03-25"),
    ]
    expect(sittingMandates(rows)).toHaveLength(2)
  })
})

describe("peakSitting", () => {
  const span = (id: string, start: string, end: string | null) => ({
    id,
    datesInOffice: { start, end },
  })

  test("a same-day handover is one seat, not two", () => {
    const rows = [span("a", "2021-10-26", "2023-06-30"), span("b", "2023-06-30", "2025-03-25")]
    expect(peakSitting(rows)).toHaveLength(1)
  })

  test("ties go to the most recent full chamber", () => {
    // Two compositions of one seat each; the later one is how the chamber
    // last stood, which is the one a closed period's arc should draw.
    const rows = [
      span("first", "2021-10-26", "2023-06-30"),
      span("then", "2023-07-01", "2025-03-25"),
    ]
    expect(peakSitting(rows).map((row) => row.id)).toEqual(["then"])
  })

  test("no spans at all returns every row", () => {
    expect(peakSitting([{ id: "x", datesInOffice: null }])).toHaveLength(1)
  })
})

/**
 * Who a period's rankings compare. A member who left a running period stopped
 * accumulating on the day they left, and ranking their total against the
 * sitting chamber put Otte (2.4 months) at 634 of 635 on prod WP21.
 */
describe("rankedMandates", () => {
  const span = (id: string, start: string, end: string | null) => ({
    id,
    datesInOffice: { start, end },
  })
  const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort()

  test("a running period compares the sitting members only", () => {
    const rows = [
      span("stays", "2025-03-25", null),
      span("otte", "2025-03-25", "2025-06-05"),
      span("baerbock", "2025-03-25", "2025-06-30"),
      span("successor", "2025-06-06", null),
    ]
    expect(ids(rankedMandates(rows))).toEqual(["stays", "successor"])
  })

  test("in a running period it is exactly the sitting chamber — one rule, not two", () => {
    const rows = [
      ...Array.from({ length: 625 }, (_, i) => span(`open-${i}`, "2025-03-25", null)),
      ...Array.from({ length: 5 }, (_, i) => span(`left-${i}`, "2025-03-25", "2026-01-31")),
      ...Array.from({ length: 5 }, (_, i) => span(`new-${i}`, "2026-02-01", null)),
    ]
    expect(rankedMandates(rows)).toEqual(sittingMandates(rows))
    expect(rankedMandates(rows)).toHaveLength(630)
  })

  test("a closed period compares every mandate, successors included", () => {
    // `sittingMandates` would answer with the chamber at its fullest — here
    // `a` and `b` — and drop `b2`, who served the second half of the period.
    // A ranking of a finished period must not lose its successors.
    const rows = [
      span("a", "2021-10-26", "2025-03-25"),
      span("b", "2021-10-26", "2023-06-30"),
      span("b2", "2023-07-01", "2025-03-25"),
    ]
    expect(sittingMandates(rows)).toHaveLength(2)
    expect(ids(rankedMandates(rows))).toEqual(["a", "b", "b2"])
  })

  test("is never empty for a non-empty roster", () => {
    const closed = [span("a", "2017-10-24", "2021-10-26")]
    expect(rankedMandates(closed)).toHaveLength(1)
    const unknown = [{ id: "x", datesInOffice: null }]
    expect(rankedMandates(unknown)).toHaveLength(1)
  })

  test("an unknown span counts as sitting in a running period, as it does for the seats", () => {
    const rows = [
      { id: "unknown", datesInOffice: null },
      span("stays", "2025-03-25", null),
      span("left", "2025-03-25", "2025-06-30"),
    ]
    expect(ids(rankedMandates(rows))).toEqual(["stays", "unknown"])
  })

  test("an unknown span cannot make a closed period look running", () => {
    // The pipeline writes `datesInOffice: None` for a row with no start date.
    // One such row in WP20 must not collapse its boards to that row and call
    // the other 699 departed.
    const rows = [
      ...Array.from({ length: 699 }, (_, i) => span(`closed-${i}`, "2021-10-26", "2025-03-25")),
      { id: "unknown", datesInOffice: null },
    ]
    expect(periodRunning(rows)).toBe(false)
    expect(rankedMandates(rows)).toHaveLength(700)
  })

  test("a month board keeps a member for the months they served through", () => {
    const rows = [
      span("stays", "2025-03-25", null),
      span("baerbock", "2025-03-25", "2025-06-30"),
      span("otte", "2025-03-25", "2025-06-05"),
      span("successor", "2025-06-06", null),
    ]
    // May: both later departures sat all month; the June successor had not
    // entered office yet.
    expect(ids(rankedMandates(rows, { from: "2025-05-01", to: "2025-05-31" }))).toEqual([
      "baerbock",
      "otte",
      "stays",
    ])
    // June: Otte left on the 5th; Baerbock's mandate ended on the 30th, and
    // ends are exclusive, so she did not sit through June either.
    expect(ids(rankedMandates(rows, { from: "2025-06-01", to: "2025-06-30" }))).toEqual([
      "stays",
      "successor",
    ])
    // A closed period ignores the month: every mandate, as before.
    const closed = [span("a", "2021-10-26", "2025-03-25"), span("b", "2021-10-26", "2023-06-30")]
    expect(rankedMandates(closed, { from: "2024-01-01", to: "2024-01-31" })).toHaveLength(2)
  })
})

describe("periodRunning", () => {
  test("is a known open mandate, not an unknown span", () => {
    expect(periodRunning([{ datesInOffice: { start: "2025-03-25", end: null } }])).toBe(true)
    expect(periodRunning([{ datesInOffice: null }])).toBe(false)
    expect(periodRunning([{ datesInOffice: { start: "2021-10-26", end: "2025-03-25" } }])).toBe(
      false,
    )
  })
})

describe("departedOn", () => {
  test("names the day a member left a running period", () => {
    expect(departedOn({ start: "2025-03-25", end: "2025-06-05" }, true)).toBe("2025-06-05")
  })

  test("a sitting member has not departed", () => {
    expect(departedOn({ start: "2025-03-25", end: null }, true)).toBeNull()
  })

  test("nobody in a closed period has departed, though every row has an end", () => {
    expect(departedOn({ start: "2021-10-26", end: "2025-03-25" }, false)).toBeNull()
    expect(departedOn({ start: "2021-10-26", end: "2023-06-30" }, false)).toBeNull()
  })

  test("an unknown span is not a departure", () => {
    expect(departedOn(null, true)).toBeNull()
    expect(departedOn(undefined, true)).toBeNull()
  })
})
