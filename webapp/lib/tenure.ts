/**
 * Time in office as a denominator.
 *
 * ## The problem this fixes
 *
 * Every leaderboard on this site ranks a total. A total is a fair comparison
 * only between members who had the same amount of time to accumulate it, and in
 * a Bundestag they do not: `datesInOffice` is stored per mandate
 * (convex/schema.ts) precisely because members join and leave mid-period. A
 * member sworn in eighteen months into a term appears on the "least recorded
 * activity" board against colleagues with twice the exposure, and the board
 * reads as a judgement about them rather than about their start date.
 *
 * That field existed and nothing divided by it. This module is the divider.
 *
 * ## Per 30 days, called a sitting month
 *
 * The unit is a 30-day month rather than a calendar one, so the divisor is a
 * count of days and not a calendar walk. It is a *rate*, so the choice of unit
 * only scales every member identically — what matters is that the unit is named
 * on the page, which `rankings.column.perMonth` does.
 *
 * ⚠ **It is not "per sitting week".** The Bundestag sits in sitting weeks —
 * roughly twenty a year — and a member's activity is concentrated in them, so a
 * true exposure denominator would count sitting weeks in the mandate span rather
 * than days. No dataset publishes the sitting calendar (§9 lists what the
 * sources carry, and it is not among them), so this divides by elapsed time and
 * the UI says so. Over a whole period the two are close, because sitting weeks
 * are spread evenly through it; over one month they are not, which is why
 * `rankings.caveat.normalised` states the limit rather than leaving it implied.
 *
 * Free of React and of `convex/`, like lib/scoring.ts and lib/dissent.ts, and
 * for the same reason: the server ranks by this figure and the browser shows it,
 * so a second copy of the formula is a second answer to "how active per month".
 */

/** One mandate's span within a period, as `mps.datesInOffice` stores it. An
 * open `end` means still serving — §6.2 is why that stays distinguishable from
 * a date, and this module has to honour the distinction to compute anything. */
export type MandateSpan = { start: string; end: string | null } | null | undefined

/** Days in the 30-day month this module normalises to. */
export const DAYS_PER_MONTH = 30

/**
 * Days below which no rate is claimed.
 *
 * ⚠ The part that is easy to leave out, and the same guard `DISSENT_MIN_BALLOTS`
 * puts on a dissent rate, for the same reason. A member sworn in four days ago
 * who tabled one motion has a rate of 7.5 motions per month — the highest in the
 * chamber, on one motion — and would top a board built to correct for exactly
 * that kind of distortion.
 *
 * 30 days: a member is compared on a per-month basis, so a member must have been
 * in office a month to be on the board at all. Below it `normalisedScore`
 * returns null, which is not zero — see there.
 */
export const MIN_TENURE_DAYS = 30

const MS_PER_DAY = 86_400_000

/** Parsed as UTC midnight, matching the schema's convention that every date is
 * a UTC calendar day. A bare `Date.parse("2025-03-25")` is already UTC, but the
 * explicit time is what keeps it that way if the format ever gains one. */
function parseDay(iso: string): number | null {
  const ms = Date.parse(`${iso}T00:00:00Z`)
  return Number.isFinite(ms) ? ms : null
}

/**
 * How many days a mandate has run, up to `asOf`.
 *
 * ## The three cases
 *
 *  - **A closed span** (`end` is a date) counts to that date: the member left,
 *    and their exposure stopped there. Counting to today would keep enlarging
 *    the denominator of someone who is no longer in office, shrinking their rate
 *    every day they are not there.
 *  - **An open span** (`end` is null) counts to `asOf` — still serving, so
 *    exposure is still accruing. That is what §6.2's open end means.
 *  - **No span at all** (`null`, the row predates the field, or an unparseable
 *    date) returns **null**, not zero. See `normalisedScore` for why the
 *    distinction has to survive this far.
 *
 * Inclusive of both endpoints: a member who served exactly one day served one
 * day, not zero. That matters only at the bottom of the range, which is exactly
 * where `MIN_TENURE_DAYS` is looking.
 *
 * `asOf` is threaded in rather than read from `Date.now()` here, the same rule
 * `passes` in convex/rankings.ts follows: every row in one query must be
 * measured against the same instant, or two members' denominators are computed
 * against clocks a few milliseconds apart.
 */
export function tenureDays(span: MandateSpan, asOf: string): number | null {
  if (!span) return null
  const start = parseDay(span.start)
  const now = parseDay(asOf)
  if (start === null || now === null) return null

  const end = span.end === null ? now : parseDay(span.end)
  if (end === null) return null

  // A span ending before it starts is a source error, not a negative tenure.
  // Null rather than a clamp to zero: zero would flow into the rate as "no
  // exposure", and this member's exposure is unknown rather than nil.
  if (end < start) return null

  // A mandate that has not begun — a future start date — is 0 rather than
  // negative, and falls below `MIN_TENURE_DAYS` either way.
  if (end === start) return 1
  return Math.floor((end - start) / MS_PER_DAY) + 1
}

/** Whole 30-day months a mandate has run, as a fraction. Null propagates. */
export function tenureMonths(span: MandateSpan, asOf: string): number | null {
  const days = tenureDays(span, asOf)
  if (days === null) return null
  return days / DAYS_PER_MONTH
}

/**
 * A total, restated as a rate per 30 days in office.
 *
 * ## Null is the answer, not zero
 *
 * Returned for a mandate with no recorded span and for one shorter than
 * `MIN_TENURE_DAYS`, and in both cases it means **"this member cannot be ranked
 * on this board"** rather than "this member scored nothing".
 *
 * The distinction is the whole point of the feature. A normalised board exists
 * to stop a short-serving member being read as inactive; returning 0 for the
 * member whose tenure is unknown or too short would put them at the bottom of
 * the *normalised* board too, which is the original injustice with an extra step.
 * Callers drop nulls from the ranking — see `getNormalisedRankings` in
 * convex/rankings.ts, which reports how many it dropped so the page can say so.
 *
 * Rounded to two places, matching `computeScore` in lib/scoring.ts and for the
 * same reason: this value is sorted on, and an unrounded float orders two
 * identical rates on the last bit.
 */
export function normalisedScore(total: number, span: MandateSpan, asOf: string): number | null {
  if (!Number.isFinite(total)) return null
  const months = tenureMonths(span, asOf)
  if (months === null || months <= 0) return null
  if (months * DAYS_PER_MONTH < MIN_TENURE_DAYS) return null
  return Math.round((total / months) * 100) / 100
}

// --- who a bottom-of-ranking board may name -------------------------------

/**
 * The span a score row measures: a whole Wahlperiode, or one month of it.
 *
 * `to` is null while the period is still running — the same "open end means
 * ongoing" convention `MandateSpan` follows, for the same reason: "until today"
 * and "until a date" are different claims about who covered it.
 */
export type ScoringWindow = { from: string; to: string | null }

/**
 * The scoring window of a period, read off its own roster.
 *
 * Derived from the mandates rather than from a table of constitution dates,
 * because the roster is what the scores were computed over and it exists for
 * every period the site holds (lib/lame-duck.ts's `ELECTORAL_TERMS` covers
 * three). The period opens at its earliest mandate start, and closes at its
 * latest mandate end — or stays open if any member is still serving.
 *
 * `month` narrows it to that calendar month, clamped to the period: WP21 was
 * constituted on 2025-03-25, and without the clamp nobody would "cover"
 * 2025-03-01…31 and that month's board would be empty.
 *
 * Null when no member has a usable span — there is then no window, and no
 * member can be shown to have covered one.
 */
export function scoringWindow(
  spans: Iterable<MandateSpan>,
  month: { from: string; to: string } | null = null,
): ScoringWindow | null {
  let from: string | null = null
  let to: string | null = null
  let open = false
  for (const span of spans) {
    if (!span) continue
    if (from === null || span.start < from) from = span.start
    if (span.end === null) open = true
    else if (to === null || span.end > to) to = span.end
  }
  if (from === null) return null
  const period: ScoringWindow = { from, to: open ? null : to }
  if (month === null) return period
  return {
    from: month.from > period.from ? month.from : period.from,
    to: period.to !== null && period.to < month.to ? period.to : month.to,
  }
}

/** Whether a mandate ran through the whole of `window` — sworn in no later than
 * it opened, and not ausgeschieden before it closed. A window still open is
 * covered only by a mandate still open; any end date is a departure. */
export function coversWindow(span: MandateSpan, window: ScoringWindow): boolean {
  if (!span) return false
  if (span.start > window.from) return false
  if (span.end === null) return true
  return window.to !== null && span.end >= window.to
}

/**
 * Whether a member's DIP activities can have reached their score at all.
 *
 * Motions, questions, reports and bill sponsorships reach a member only through
 * `dipPersonId` (§7.2, `from_dip_person_id` in pipeline/…/join.py), so a member
 * the crosswalk never resolved scores zero on all four whatever they tabled.
 *
 * `periodHasCrosswalk` is whether *any* mandate of the period carries the id.
 * When none does, the crosswalk was never persisted onto that roster — measured
 * on prod: 0 of 700 WP20 and WP19 rows, whose scores nonetheless carry
 * thousands of attributed motions — so a null there says nothing about this
 * member and is not held against them. Within a period that has the crosswalk,
 * a null is a member it failed to resolve (4 of WP21's 635).
 */
export function hasDipIdentity(
  mp: { dipPersonId: string | null },
  periodHasCrosswalk: boolean,
): boolean {
  return !periodHasCrosswalk || mp.dipPersonId !== null
}

/**
 * Whether a member may be named at the bottom of a ranking of totals.
 *
 * ## Why the bottom has a stricter rule than the top
 *
 * A low total is read as "this person did little", and two kinds of member
 * reach the bottom for reasons that are not about what they did:
 *
 *  - **Part of the window, not all of it** (`coversWindow`). A successor sworn
 *    in late, or a member who left mid-term, had less time to accumulate a
 *    total. On prod WP21 two of the five names on the home board (Otte,
 *    Foullong) had left in 2025.
 *  - **No DIP person identity** (`hasDipIdentity`). The other three (Trabert,
 *    Knodel, Mützenich) were members the crosswalk never resolved, so none of
 *    their motions or questions could reach their score.
 *
 * Both are gaps in what we can measure rather than facts about the member, so
 * the member is left off the board rather than named on it. The top needs no
 * such rule: incomplete data only ever lowers a total.
 */
export function hasFullDataBasis(
  mp: { datesInOffice: MandateSpan; dipPersonId: string | null },
  window: ScoringWindow | null,
  periodHasCrosswalk: boolean,
): boolean {
  if (window === null) return false
  return hasDipIdentity(mp, periodHasCrosswalk) && coversWindow(mp.datesInOffice, window)
}

/**
 * Which half of `hasFullDataBasis` a board needs.
 *
 *  - `"full"` — a board of totals: both the window and the DIP identity.
 *  - `"identity"` — the per-month-in-office board, which already divides by
 *    tenure and so compares a partial mandate fairly; only the missing DIP
 *    identity still pushes a member down for want of data.
 */
export type BottomRule = "full" | "identity"

/**
 * The bottom-of-board rule for one period, ready to apply row by row.
 *
 * Takes the **whole** roster, not the rows a filter admitted: the window and
 * the crosswalk test are properties of the period, and computing them over
 * "CDU/CSU members from Bavaria" would move the window with the filter.
 *
 * `month` is `monthWindow(month)` from convex/activityScores.ts, or null for
 * the period total.
 */
export function fullDataBasis<T extends { datesInOffice: MandateSpan; dipPersonId: string | null }>(
  roster: readonly T[],
  month: { from: string; to: string } | null,
  rule: BottomRule = "full",
): (mp: T) => boolean {
  const periodHasCrosswalk = roster.some((mp) => mp.dipPersonId !== null)
  if (rule === "identity") return (mp) => hasDipIdentity(mp, periodHasCrosswalk)
  const window = scoringWindow(
    roster.map((mp) => mp.datesInOffice),
    month,
  )
  return (mp) => hasFullDataBasis(mp, window, periodHasCrosswalk)
}

// --- who holds a seat -------------------------------------------------------
//
// Here rather than in convex/stats.ts because four Convex modules (stats, mps,
// seating, inquiry) need the same answer, and the answer is about
// `datesInOffice` — this module's subject. Pure, so it is tested directly.

/** Anything carrying a mandate span — an `mps` row, or a test fixture. */
type Spanned = { datesInOffice: MandateSpan }

/** Whether a mandate held its seat on `day` (an ISO date). Ends are exclusive:
 * a seat handed over on one date is a succession, not two seats for a day. An
 * unknown span counts throughout — it is unknown, not empty. */
function sitsOn(row: Spanned, day: string): boolean {
  const span = row.datesInOffice
  if (!span) return true
  return span.start <= day && (span.end === null || span.end > day)
}

/**
 * The mandates that make up the chamber — the rows every seat count, the
 * seating arc and the per-Fraktion totals are drawn from.
 *
 * ## While a period runs: who sits today
 *
 * An open `end` means still serving (convex/schema.ts), so the chamber is the
 * open mandates. Members who left mid-period — the predecessor of every
 * successor — are excluded from the seats and, through `rankedMandates`, from
 * the rankings; their rows stay on the roster (`/mps`, profiles), because their
 * record is real even though their seat is now someone else's. A missing `datesInOffice` counts as
 * serving: the span is unknown rather than closed, and dropping those would
 * under-report the chamber on a partial ingest.
 *
 * Before ENG-305 the arc and the group counts used every mandate row instead,
 * so the dashboard printed "635 Sitze" beside "630 Abgeordnete" for WP21.
 *
 * ## Once it has ended: the chamber at its fullest
 *
 * ⚠ **A closed period has no open mandates at all.** Every WP20 row carries the
 * dissolution as its `end`, so "who sits today" is nobody — which would set
 * `empty` and have the home page say a full roster has no data. The honest
 * figure is the seats the period held: the mandates in office on the day the
 * most were (`peakSitting`). For the live period both rules give `635 − 5`.
 */
export function sittingMandates<Row extends Spanned>(rows: readonly Row[]): Row[] {
  const open = rows.filter(isOpen)
  return open.length > 0 ? open : peakSitting(rows)
}

/** An open mandate — still serving, or a span that is unknown rather than
 * closed. Who `sittingMandates` seats. */
function isOpen(row: Spanned): boolean {
  return row.datesInOffice?.end == null
}

/**
 * Whether a period is still running: at least one mandate is *known* to be
 * open — a recorded span with no end.
 *
 * ⚠ Stricter than `isOpen`, deliberately. An unknown span counts as serving for
 * a seat count (so a partial ingest does not under-report the chamber), but it
 * says nothing about whether the period is over. Were it enough, one WP20 row
 * the pipeline wrote without a start date (`datesInOffice: None`,
 * pipeline/…/transform.py) would make the whole closed period "running", and
 * `rankedMandates` would rank that one row and call the other 699 departed.
 *
 * The one answer to "is this period running" for the rankings, the group means
 * and the roster's status filter — exported so the browser does not restate it.
 */
export function periodRunning(rows: readonly Spanned[]): boolean {
  return rows.some((row) => row.datesInOffice != null && row.datesInOffice.end === null)
}

/**
 * The mandates a period's rankings compare — every leaderboard of totals, the
 * home page's two boards, and the per-Fraktion means.
 *
 * ## While a period runs: the sitting members, by `sittingMandates`
 *
 * A total is a fair comparison only between members who are still adding to
 * it. A member who left mid-period stopped accumulating on the day they left,
 * so ranked against colleagues who kept going they sink to the bottom and read
 * as inactive. Measured on prod WP21 before this rule: Henning Otte (2.4 months,
 * then Wehrbeauftragter) ranked 634 of 635 by total score, Baerbock 629,
 * Foullong 631, Habeck 628, Träger 602.
 *
 * So a running period ranks exactly the members `sittingMandates` seats —
 * deliberately the same rule, not a second one, so "630 Sitze" on the
 * dashboard and "630 ranked" on /rankings are the same 630 people. The departed
 * keep their profile, their record and their place in the roster; they are
 * only not *compared*.
 *
 * ## Once it has ended: every mandate
 *
 * ⚠ **Not `sittingMandates` there.** A closed period has no open mandate, so
 * that function falls back to `peakSitting` — the chamber on its fullest day.
 * That is the right answer for a seat count and the wrong one for a ranking: it
 * would silently drop every successor sworn in after that day (33 of WP19's 700,
 * 27 of WP20's) from every board of a period that is over and that they served
 * in. A closed period's boards therefore rank all of its mandates, exactly as
 * they did before this rule, and the bottom of those boards is still guarded by
 * `hasFullDataBasis`, which withholds partial mandates.
 *
 * Every row is returned for a closed period and the open subset for a running
 * one, so the result is never empty for a non-empty roster — the failure mode
 * `sittingMandates`' own header warns about. Whether the period is running is
 * `periodRunning`, which an unknown span cannot tip.
 *
 * `month` narrows a running period to the members still in office at the end
 * of that month — see the body.
 */
export function rankedMandates<Row extends Spanned>(
  rows: readonly Row[],
  month: { from: string; to: string } | null = null,
): Row[] {
  if (!periodRunning(rows)) return [...rows]
  if (month === null) return sittingMandates(rows)
  // A month board asks who was compared *that month*, not who sits today: a
  // member who left in August served all of May, and dropping them from May's
  // board would be the bug inverted. So a departure counts against a month
  // only once it is on or before the month's last day — ends are exclusive,
  // as in `sitsOn`, so a member whose mandate ended on the 30th of June did
  // not sit through June. With no month this is exactly `sittingMandates`.
  //
  // The other edge: a successor sworn in after the month ended had not entered
  // office yet, so an open mandate alone does not make them comparable for it.
  // An unknown span still counts, as everywhere in this file.
  return rows.filter((row) => {
    const span = row.datesInOffice
    if (span == null) return true
    if (span.start > month.to) return false
    return span.end === null || span.end > month.to
  })
}

/** `rankedMandates`, as the set of `internalId`s a query filters score rows
 * by. One helper so the boards, the home query and the group means cannot
 * build the set three slightly different ways. */
export function rankedMandateIds<Row extends Spanned & { internalId: string }>(
  rows: readonly Row[],
  month: { from: string; to: string } | null = null,
): Set<string> {
  return new Set(rankedMandates(rows, month).map((row) => row.internalId))
}

/**
 * The mandates in office on the day the most of them overlapped.
 *
 * Candidate days are the start dates: the count only rises when someone
 * starts, so the maximum is always reached on one. Ties go to the **latest**
 * such day — the chamber as it most recently stood at full strength, rather
 * than an earlier composition of the same size. Quadratic in the worst case,
 * which here is ~100 distinct start days × ~770 rows for the largest period:
 * trivially inside one query.
 *
 * A row with no span sits throughout (see `sitsOn`); a roster made only of
 * those has no candidate day and is returned whole.
 */
export function peakSitting<Row extends Spanned>(rows: readonly Row[]): Row[] {
  const days = new Set<string>()
  for (const row of rows) if (row.datesInOffice) days.add(row.datesInOffice.start)
  if (days.size === 0) return [...rows]
  let best: Row[] = []
  for (const day of [...days].sort()) {
    const sitting = rows.filter((row) => sitsOn(row, day))
    if (sitting.length >= best.length) best = sitting
  }
  return best
}

/**
 * The day a member left, if they left during a period that is still running —
 * the members `rankedMandates` leaves out, named one at a time.
 *
 * `running` is the caller's, because one mandate row cannot tell whether its
 * period is over: every WP20 row carries an end date, and none of those members
 * "left" in the sense this means. Where the roster is at hand it is
 * `periodRunning(roster)`; a profile, which holds one row, passes
 * `isCurrentPeriod` from lib/period.ts.
 *
 * Null for a sitting member, for any member of a closed period, and for an
 * unknown span — unknown is not departed, the rule `sittingMandates` applies.
 */
export function departedOn(span: MandateSpan, running: boolean): string | null {
  if (!running || !span) return null
  return span.end
}
