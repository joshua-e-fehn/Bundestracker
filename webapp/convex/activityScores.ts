import { type Infer, v } from "convex/values"
import { absenceDuring, absencesByMember } from "../lib/absences"
import {
  daysInSpans,
  dominantOffice,
  executiveSpans,
  finaliseMemberScores,
  type GovernmentInputs,
  type GovernmentMember,
  governmentFormation,
  inSpans,
  intersectSpans,
  leaveSpans,
  monthsFor,
  rankingExposure,
} from "../lib/government-score"
import { partyFor } from "../lib/parties"
import {
  type AreaInputs,
  countsBreakdown as breakdownOf,
  DEFAULT_WEIGHTS,
  daysInOffice,
  elapsedDaysInMonth,
  isFullCommitteeChair,
  isOddMonth,
  MIN_FRAKTION_REFERENCE,
  MIN_REFERENCE_MONTH_SHARE,
  MIN_REFERENCE_MONTHS,
  MONTH_DAYS,
  type OfficeMark,
  PROVISIONAL_MONTHS,
  type ScoringMember,
} from "../lib/scoring"
import { fullDataBasis, periodRunning, rankedMandateIds, scoringWindow } from "../lib/tenure"
import type { Doc } from "./_generated/dataModel"
import { internalMutation, type MutationCtx, type QueryCtx, query } from "./_generated/server"
import { activityDates } from "./activities"
import { committeeSeats } from "./committees"
import { pageLimit, upsertRow, withId } from "./lib/ingest"
import { mpLabel, periodRoster, photoFields, requireMandate } from "./mps"
import {
  activityScoreDerived,
  activityScoreInput,
  areaScores,
  areaWeights as areaWeightsValidator,
  scoreBreakdown,
} from "./schema"
import { speechDates } from "./speeches"
import { ballotDates, voteTallyByMonth } from "./votes"

/**
 * Computed activity scores and the rankings over them.
 *
 * The maths is not here — it is in lib/scoring.ts, outside `convex/`, because
 * both sides need it: this module computes and stores a score under the default
 * weights, while a signed-in user re-weights their own view live in the browser
 * (`userPreferences.customWeights`). One formula, two callers.
 *
 * One row per (MP, Wahlperiode, month), `month` being `YYYY-MM` or **null for
 * the whole period** — the monthly rows feed the contribution graph, the null
 * row is the total the rankings sort on.
 *
 * ## Two phases (ENG-368)
 *
 * `totalScore` is a weighted mean of four area percentiles, and a percentile
 * needs the whole roster. So scoring is split:
 *
 *  1. `recomputeScores` — batched by MP — gathers each member's raw counts for
 *     the period and one month and stores them as `areaInputs` (plus the legacy
 *     count columns). It never touches `totalScore` on an existing row.
 *  2. `finaliseScores` — one transaction per (period, window) — reads every
 *     row's `areaInputs`, computes the reference, percentiles, the reliability
 *     shrinkage of initiatives, totals and exact ranks, writes `totalScore` and
 *     `areaScores`, and freezes the period's parameters in `scoreParameters`.
 *
 * The nightly sweep and the pipeline's `scores` command run both, phase 2 only
 * after phase 1 has covered the roster.
 *
 * Three limits on what a score claims are structural and no weighting removes
 * them (named ballots only; committee work for the current period only; words,
 * not speech count). lib/scoring.ts sets them out; they belong in the UI.
 */

// --- read models ----------------------------------------------------------

const activityScoreDoc = v.object({
  id: v.id("activityScores"),
  ...activityScoreInput,
  ...activityScoreDerived,
  createdAt: v.number(),
  updatedAt: v.number(),
})

const toScoreDoc = withId<"activityScores">

// --- the window -----------------------------------------------------------

/**
 * The ISO date range a `month` argument covers.
 *
 * Null means the whole Wahlperiode, expressed as a range wide enough to contain
 * any of them rather than as an absent bound. Every read downstream is an index
 * range with both ends closed — an open-ended range is the shape that eventually
 * scans a table, so there is no code path here that produces one.
 *
 * The end date is computed rather than "the 31st": comparing ISO strings makes
 * `2026-02-31` sort correctly even though it is not a date, but it would also
 * silently include a `2026-02-30` typo from the source. Asking `Date` for the
 * real last day costs nothing and keeps the bound meaningful.
 *
 * The shape is checked before the numbers, and zero-padding is part of the
 * shape. `"2026-6"` parses to a perfectly valid year and month, so a numeric
 * check alone passes it — and then every bound built from it (`"2026-6-01"` …
 * `"2026-6-30"`) sorts *above* every real date in that year, because `"6" >
 * "1"` lexicographically. The window matches nothing, the MP scores zero for a
 * month they worked, and nothing anywhere errors. `month` is also the stored
 * key, so the zero row is written under a spelling no reader will ever query.
 */
const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/

/** Exported for convex/activityScores.test.ts. Not a Convex function, so it
 * costs nothing at the API surface — and the padding rule above is the kind of
 * bug that produces a plausible zero rather than an error, which is exactly
 * what a test is for. */
export function monthWindow(month: string | null): { from: string; to: string } {
  if (month === null) return { from: "1949-01-01", to: "2999-12-31" }
  if (!MONTH_PATTERN.test(month)) {
    throw new Error(`Invalid month "${month}": expected zero-padded YYYY-MM, e.g. 2026-06`)
  }
  const [year, monthIndex] = month.split("-").map(Number)
  // Day 0 of the next month is the last day of this one.
  const lastDay = new Date(Date.UTC(year, monthIndex, 0)).getUTCDate()
  return {
    from: `${month}-01`,
    to: `${month}-${String(lastDay).padStart(2, "0")}`,
  }
}

// --- computation ----------------------------------------------------------

/**
 * The measured activity behind one score row: the raw counts the legacy
 * columns display, and the percentile score's phase-1 inputs (`AreaInputs`).
 *
 * Named because two things produce one — a window read from the database, and
 * the same window narrowed in memory from a wider one already read — and
 * keeping them one type is what makes the month row and the period row the
 * same computation over different date bounds.
 */
type Gathered = {
  counts: {
    motions: number
    speechWords: number
    questions: number
    reports: number
    committees: number
    billSponsorships: number
  }
  speechCount: number
  participation: { cast: number; eligible: number }
  area: AreaInputs
}

type PeriodRows = Awaited<ReturnType<typeof gatherPeriod>>

/**
 * One MP's raw rows for a whole period — read **once**, then narrowed per window.
 *
 * Reading the period once and slicing costs what the period total alone used
 * to: `recomputeScores` writes the month and the period row, and the month's
 * window is inside the period's. Each read is period-scoped by its index
 * (`voteRecordScopeFields` in convex/schema.ts, `speechDates`).
 *
 * Committee seats carry no activity dates; they are read once and used for the
 * seat count and for the full-committee chair credit (ENG-368).
 *
 * The counts come from the source tables, not from `activityEvents`: the feed is
 * derived and may lag, and a score built on derived data would compound any gap
 * in it.
 */
export async function gatherPeriod(ctx: QueryCtx, mpInternalId: string, wahlperiode: number) {
  const { from, to } = monthWindow(null)
  const [activities, speeches, ballots, seats, offices] = await Promise.all([
    activityDates(ctx, mpInternalId, wahlperiode, from, to),
    speechDates(ctx, mpInternalId, wahlperiode, from, to),
    ballotDates(ctx, mpInternalId, wahlperiode, from, to),
    committeeSeats(ctx, mpInternalId, wahlperiode),
    // The period's offices (WP21: ~70 rows), for the government area
    // (ENG-370): the member's own say which days were spent in executive
    // office, and the earliest appointment dates the government's formation.
    ctx.db
      .query("governmentOffices")
      .withIndex("by_wahlperiode", (q) => q.eq("wahlperiode", wahlperiode))
      .collect(),
  ])
  return {
    activities,
    speeches,
    ballots,
    seats,
    offices: offices.filter((office) => office.mpInternalId === mpInternalId),
    formation: governmentFormation(offices),
  }
}

/** Whether a seat with optional day-level dates overlaps `[from, to]`. Seats
 * without dates count for the whole period. End dates are exclusive. */
function seatOverlaps(
  seat: { startDate: string | null; endDate: string | null },
  from: string,
  to: string,
): boolean {
  if (seat.startDate !== null && seat.startDate > to) return false
  if (seat.endDate !== null && seat.endDate <= from) return false
  return true
}

/**
 * The gathered inputs for one window, sliced out of a period already read.
 *
 * ⚠ The rules for what counts are not here: they are in the per-source helpers
 * (`activityDates`' bucket and credit, `speechDates`' `delivered`,
 * `ballotDates`' `cast`/`excused`) and in lib/scoring.ts. This only aggregates
 * the rows they returned. Bounds are inclusive on both ends, as `monthWindow`.
 *
 * `month` decides the exposure: the period row divides by days in office /
 * 30.4375, a month row by the share of the month's elapsed days in office.
 */
export function narrow(
  period: PeriodRows,
  span: { start: string; end: string | null } | null,
  month: string | null,
  asOf: string,
): Gathered {
  const { from, to } = monthWindow(month)
  // Executive office (ENG-370): the days that count towards the government
  // area, and the days in between that count as backbench work.
  const executive = executiveSpans(period.offices, span)
  const inOffice = (date: string) => executive.length > 0 && inSpans(executive, date, asOf)
  // Before the period's first appointment the outgoing cabinet is in
  // caretaker office and no committee is constituted, so those weeks are
  // neither government work nor a backbench stretch to blend in.
  const formation = period.formation ?? from
  const benchFrom = formation > from ? formation : from
  const onBench = (date: string) => date >= benchFrom && !inOffice(date)
  const tallies: Record<string, number> = {}
  let rapporteurships = 0
  let initCredit = 0
  let initOdd = 0
  let initEven = 0
  const bench = { rapporteurships: 0, initCredit: 0, initOdd: 0, initEven: 0 }
  const gov = { answers: 0, declarations: 0, bundesrat: 0 }
  const befragungDays = new Set<string>()
  for (const row of period.activities) {
    if (row.date < from || row.date > to) continue
    tallies[row.bucket] = (tallies[row.bucket] ?? 0) + 1
    const office = inOffice(row.date)
    const benchDay = onBench(row.date)
    if (row.rapporteur) {
      rapporteurships++
      if (benchDay) bench.rapporteurships++
    }
    if (row.credit > 0) {
      initCredit += row.credit
      if (isOddMonth(row.date)) initOdd += row.credit
      else initEven += row.credit
      if (benchDay) {
        bench.initCredit += row.credit
        if (isOddMonth(row.date)) bench.initOdd += row.credit
        else bench.initEven += row.credit
      }
    }
    if (office && row.government !== null) {
      if (row.government === "answer") gov.answers++
      else if (row.government === "declaration") gov.declarations++
      else if (row.government === "bundesrat") gov.bundesrat++
      else befragungDays.add(row.date)
    }
  }

  let speechCount = 0
  let wordCount = 0
  let speakWords = 0
  let benchWords = 0
  let govWords = 0
  for (const row of period.speeches) {
    if (row.protocolDate < from || row.protocolDate > to) continue
    speechCount++
    wordCount += row.wordCount
    const office = inOffice(row.protocolDate)
    // A member in office speaking in a Regierungsbefragung is on the
    // government bench answering, not asking: one appearance per sitting day.
    if (office && row.befragung) befragungDays.add(row.protocolDate)
    if (!row.delivered) continue
    speakWords += row.wordCount
    if (office) govWords += row.wordCount
    else if (onBench(row.protocolDate)) benchWords += row.wordCount
  }

  let cast = 0
  let eligible = 0
  let votesCast = 0
  let votesEligible = 0
  const benchVotes = { cast: 0, eligible: 0 }
  const govVotes = { cast: 0, eligible: 0 }
  const excusedDates: string[] = []
  for (const row of period.ballots) {
    if (row.excused) excusedDates.push(row.date)
    if (row.date < from || row.date > to) continue
    eligible++
    if (row.cast) cast++
    if (row.excused) continue
    votesEligible++
    if (row.cast) votesCast++
    const tally = inOffice(row.date) ? govVotes : onBench(row.date) ? benchVotes : null
    if (tally === null) continue
    tally.eligible++
    if (row.cast) tally.cast++
  }

  const chair = period.seats.some(
    (seat) => isFullCommitteeChair(seat) && seatOverlaps(seat, from, to),
  )

  const days = daysInOffice(span, from, to, asOf)
  const elapsed = month === null ? 0 : elapsedDaysInMonth(month, asOf)
  const months = monthsFor(days.days, month, elapsed)

  let government: GovernmentInputs | undefined
  const officeDays = daysInSpans(executive, from, to, asOf)
  if (officeDays.days > 0) {
    // Statutory leave in office is taken off the government exposure, as its
    // ballots are taken off the vote count (report §6.4).
    const leave = daysInSpans(intersectSpans(executive, leaveSpans(excusedDates)), from, to, asOf)
    const mandateFromFormation = daysInOffice(span, benchFrom, to, asOf)
    const benchDays = {
      days: Math.max(0, mandateFromFormation.days - officeDays.days),
      odd: Math.max(0, mandateFromFormation.odd - officeDays.odd),
      even: Math.max(0, mandateFromFormation.even - officeDays.even),
    }
    government = {
      officeMonths: monthsFor(officeDays.days, month, elapsed),
      leaveMonths: monthsFor(leave.days, month, elapsed),
      speakWords: govWords,
      answers: gov.answers,
      befragungen: befragungDays.size,
      declarations: gov.declarations,
      bundesrat: gov.bundesrat,
      votesCast: govVotes.cast,
      votesEligible: govVotes.eligible,
      backbench:
        benchDays.days > 0
          ? {
              months: monthsFor(benchDays.days, month, elapsed),
              speakWords: benchWords,
              rapporteurships: bench.rapporteurships,
              chair,
              initCredit: bench.initCredit,
              initOdd: bench.initOdd,
              initEven: bench.initEven,
              monthsOdd: benchDays.odd / MONTH_DAYS,
              monthsEven: benchDays.even / MONTH_DAYS,
              votesCast: benchVotes.cast,
              votesEligible: benchVotes.eligible,
            }
          : null,
    }
  }

  return {
    counts: {
      motions: tallies.motions ?? 0,
      // Words, not segments — every recorded word, as the column always held.
      // The score's speaking area reads `area.speakWords` (delivered only).
      speechWords: wordCount,
      questions: tallies.questions ?? 0,
      reports: tallies.reports ?? 0,
      committees: period.seats.length,
      billSponsorships: tallies.billSponsorships ?? 0,
    },
    speechCount,
    participation: { cast, eligible },
    area: {
      months,
      speakWords,
      rapporteurships,
      chair,
      initCredit,
      initOdd,
      initEven,
      monthsOdd: days.odd / MONTH_DAYS,
      monthsEven: days.even / MONTH_DAYS,
      votesCast,
      votesEligible,
      ...(government ? { government } : {}),
    },
  }
}

/** The window's seven recorded counts, in the shape `scoreBreakdown` stores
 * (lib/scoring.ts `countsBreakdown`). Displayed, not weighted. */
function countsBreakdown(gathered: Gathered): Infer<typeof scoreBreakdown> {
  const { counts, participation } = gathered
  return breakdownOf({
    motions: counts.motions,
    speeches: counts.speechWords,
    questions: counts.questions,
    reports: counts.reports,
    voteParticipation:
      participation.eligible === 0 ? 0 : participation.cast / participation.eligible,
    committees: counts.committees,
    billSponsorships: counts.billSponsorships,
  })
}

/**
 * Writes one (MP, period, month) row's phase-1 fields.
 *
 * `totalScore` and `areaScores` are phase 2's and are **left as they are** on
 * an existing row: until `finaliseScores` runs for the window, the board keeps
 * reading the last finalised score rather than a placeholder. A new row starts
 * at 0 with no `areaScores`, which the UI renders as "not yet computed".
 */
async function storeInputs(
  ctx: MutationCtx,
  mpInternalId: string,
  wahlperiode: number,
  month: string | null,
  gathered: Gathered,
  now: number,
): Promise<{ created: boolean }> {
  const { counts, speechCount, participation } = gathered
  const existing = await ctx.db
    .query("activityScores")
    .withIndex("by_mpInternalId_and_wahlperiode_and_month", (q) =>
      q.eq("mpInternalId", mpInternalId).eq("wahlperiode", wahlperiode).eq("month", month),
    )
    .unique()

  const fields = {
    motionCount: counts.motions,
    speechCount,
    speechWordCount: counts.speechWords,
    questionCount: counts.questions,
    reportCount: counts.reports,
    voteParticipationRate:
      participation.eligible === 0 ? 0 : participation.cast / participation.eligible,
    committeeCount: counts.committees,
    billSponsorshipCount: counts.billSponsorships,
    scoreBreakdown: countsBreakdown(gathered),
    areaInputs: gathered.area,
    updatedAt: now,
  }
  if (existing) {
    await ctx.db.patch(existing._id, fields)
    return { created: false }
  }
  await ctx.db.insert("activityScores", {
    mpInternalId,
    wahlperiode,
    month,
    totalScore: 0,
    ...fields,
    createdAt: now,
  })
  return { created: true }
}

/**
 * Phase 1 for one member: the period row, and optionally one month — from a
 * single read of their period, so the two cannot disagree.
 */
async function computeAndStore(
  ctx: MutationCtx,
  mp: Pick<Doc<"mps">, "internalId" | "datesInOffice">,
  wahlperiode: number,
  month: string | null,
  now: number,
): Promise<{ created: boolean }> {
  const period = await gatherPeriod(ctx, mp.internalId, wahlperiode)
  const asOf = new Date(now).toISOString().slice(0, 10)
  if (month !== null) {
    await storeInputs(
      ctx,
      mp.internalId,
      wahlperiode,
      month,
      narrow(period, mp.datesInOffice, month, asOf),
      now,
    )
  }
  return await storeInputs(
    ctx,
    mp.internalId,
    wahlperiode,
    null,
    narrow(period, mp.datesInOffice, null, asOf),
    now,
  )
}

/**
 * Phase 1 for one MP: the period row and one month's raw inputs.
 *
 * Idempotent, which is what makes it safe as a cron target. The score itself
 * is `finaliseScores`' job, because a percentile needs the whole roster.
 */
export const computeScore = internalMutation({
  args: {
    mpInternalId: v.string(),
    wahlperiode: v.number(),
    month: v.union(v.null(), v.string()),
  },
  returns: v.object({ created: v.boolean() }),
  handler: async (ctx, args) => {
    const mp = await requireMandate(ctx, args.mpInternalId, args.wahlperiode)
    return await computeAndStore(ctx, mp, args.wahlperiode, args.month, Date.now())
  },
})

/**
 * Ceiling on how many MPs one `recomputeScores` call may score.
 *
 * ## The number this was derived from
 *
 * A slice's cost is the sum of four per-MP reads in four other modules. The
 * nightly sweep of 2026-07-27 crossed the limit and the deployment recorded what
 * it had touched: 32 002 documents for **25** MPs.
 *
 * | table       | documents | after this branch |
 * |-------------|-----------|-------------------|
 * | voteRecords |    10 270 | ~1 700 |
 * | voteSheets  |    10 245 | **0** |
 * | activities  |     8 604 | ~4 300 |
 * | speeches    |     2 111 | ~800 |
 * | mps         |       772 | ~25 |
 *
 * ~1 280 documents per MP, and three separate causes, all of them now fixed:
 *
 *  - **`voteParticipation` read the member's whole career and fetched a sheet
 *    per record** to find out which period each vote belonged to. That is the
 *    10 270 + 10 245 pair — a 1:1 ratio, which is the N+1 made visible — and
 *    64 % of the transaction. `voteRecords` now carries its ballot's period and
 *    date, so the read is one index range and no sheet is touched.
 *  - **Every input was gathered twice**, once for the month and once for the
 *    period total, over windows where the first is a subset of the second.
 *    `gatherPeriod` now reads the period once and derives both.
 *  - **The roster read was quadratic.** `.take(cursor + batchSize + 1)` re-reads
 *    every member the sweep has already scored, so a 635-member sweep at 8 per
 *    slice read ~25 000 `mps` rows in total. The cursor is now an `internalId`,
 *    so a slice reads its own members and no others.
 *
 * ## Why the ceiling stays at 8 anyway
 *
 * It is no longer load-bearing, and that is the point of leaving it alone: the
 * per-MP cost is now ~230 documents rather than ~1 280, so 8 members is ~1 800
 * against Convex's 32 000 — a 17× margin where it used to be 2×. Raising it
 * would spend that margin on wall-clock the sweep does not need (it runs
 * unattended at 03:15) and would re-couple the batch size to a corpus that keeps
 * growing. `scripts/score-period.py` parallelises across cursors instead, which
 * is where throughput actually comes from.
 *
 * ## Why a dedicated ceiling rather than `pageLimit`
 *
 * `pageLimit` clamps to `MAX_PAGE`, which convex/lib/ingest.ts deliberately
 * raised to **700** so the roster could be listed in one page. Applied to *this*
 * argument it authorises 700 MPs — the whole chamber — in one transaction,
 * which is the exact shape this function's own header says it exists to avoid.
 * The two numbers answer different questions: how many rows may cross the wire,
 * and how many transactions' worth of reads may be attempted at once. Sharing
 * one constant between them is how the second silently inherited the first.
 *
 * Clamps rather than rejects, unlike `assertBatchSize`. An oversized *write*
 * batch must fail so the pipeline can chunk and retry, but an oversized score
 * slice has a correct smaller answer: take fewer MPs and report a `nextCursor`.
 * Every caller already loops on that cursor, so a clamped slice completes the
 * same roster in more passes rather than dropping anyone.
 *
 * Exported for convex/activityScores.test.ts.
 */
export const MAX_SCORE_BATCH = 8

export function scoreBatchSize(requested: number | undefined): number {
  // `Number.isFinite` first, for `pageLimit`'s reason: NaN survives `Math.min`
  // and would reach `.slice(cursor, NaN)` as an empty slice — a sweep that
  // reports `scored: 0` and terminates, which reads as a fully-scored roster.
  if (requested === undefined || !Number.isFinite(requested)) return MAX_SCORE_BATCH
  return Math.max(1, Math.min(MAX_SCORE_BATCH, Math.floor(requested)))
}

/**
 * Recomputes a slice of the roster — the cron's unit of work.
 *
 * Batched by MP rather than run for the whole chamber in one transaction:
 * scoring one MP reads their activities, speeches, votes and committees, so 630
 * of them in one function would blow through Convex's per-transaction read
 * limit. `crons.ts` walks the roster in slices of this size, and `cursor`/
 * `hasMore` is how it knows where it got to.
 *
 * `month` null recomputes only the period total; passing a month recomputes
 * both it and the total, because a month's data changing changes the total too.
 * It no longer costs twice what its MP count suggests: both rows come from one
 * `gatherPeriod` per member — see `computeAndStore`.
 *
 * ## ⚠ The cursor is a member id, not an offset
 *
 * It used to be an integer offset, which meant seeking to it:
 * `.take(cursor + batchSize + 1)` re-read every member already scored, so the
 * paging cost grew with the square of the roster — measured at 509 documents to
 * fetch 8 members at offset 500, against 9 at offset 0. A whole 635-member sweep
 * spent ~25 000 `mps` reads paging through 635 rows.
 *
 * Now it is the `internalId` the previous slice ended on, and the read is
 * `.gt("internalId", cursor)` off `by_wahlperiode_and_internalId` — `batchSize + 1`
 * documents wherever the slice starts. Deliberately a member id rather than a
 * `.paginate()` token, which is also O(page) but opaque:
 * `scripts/score-period.py` shards a period across workers and can only do that
 * if slice boundaries are derivable from the roster it already reads. An id it
 * can compute; a token it cannot.
 *
 * Callers pass the `nextCursor` they were given and nothing else, which is what
 * they already did. `null`/absent means "start at the beginning".
 */
export const recomputeScores = internalMutation({
  args: {
    wahlperiode: v.number(),
    month: v.union(v.null(), v.string()),
    /** The `internalId` the previous slice ended on; absent or null starts at
     * the beginning of the period's roster. */
    cursor: v.optional(v.union(v.null(), v.string())),
    batchSize: v.optional(v.number()),
  },
  returns: v.object({
    scored: v.number(),
    nextCursor: v.union(v.null(), v.string()),
    hasMore: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const batchSize = scoreBatchSize(args.batchSize)
    const after = args.cursor ?? null

    // One past the end of the slice: the extra row is what answers `hasMore`
    // without reading the members this call will not score. The seek is part of
    // the range rather than a slice of a larger read, which is what makes the
    // cost independent of how far into the roster this slice sits.
    const window = await ctx.db
      .query("mps")
      .withIndex("by_wahlperiode_and_internalId", (q) =>
        after === null
          ? q.eq("wahlperiode", args.wahlperiode)
          : q.eq("wahlperiode", args.wahlperiode).gt("internalId", after),
      )
      .take(batchSize + 1)

    const slice = window.slice(0, batchSize)
    const now = Date.now()
    for (const mp of slice) {
      // One call, both rows: `computeAndStore` writes the month (when asked) and
      // the period total from a single read of the member's period.
      await computeAndStore(ctx, mp, args.wahlperiode, args.month, now)
    }

    // Strictly more than the slice means a member the `take` saw and this call
    // did not score. An exhausted roster returns a null cursor, which is what
    // stops the sweep rescheduling itself.
    const hasMore = window.length > batchSize
    return {
      scored: slice.length,
      nextCursor: hasMore ? (slice.at(-1)?.internalId ?? null) : null,
      hasMore,
    }
  },
})

// --- phase 2: finalise ----------------------------------------------------

/** Whether a finalised score row belongs to a government office holder or a
 * Präsidium member — who never appear on a least-active board (ENG-369). */
export function heldOffice(row: { areaScores?: { office: OfficeMark } }): boolean {
  return row.areaScores?.office != null
}

/** Whether phase 2 found a documented absence in the row's window
 * (`mandateAbsences`): scored, but not ranked and not in the reference. */
export function hasDocumentedAbsence(row: { areaScores?: { absent?: boolean } }): boolean {
  return row.areaScores?.absent === true
}

/**
 * Whether a finalised score row is below the exposure floor and so has no
 * exact rank: fewer than `MIN_REFERENCE_MONTHS` in office in the period, or
 * less than `MIN_REFERENCE_MONTH_SHARE` of the month for a month row.
 *
 * Every area is a rate per month in office, so a successor sworn in a fortnight
 * ago — or a member with one day of the month — divides a handful of records by
 * a tiny exposure and lands at the top of the chamber. Their percentiles stay on
 * their profile; the boards that rank by `totalScore` leave them out and count
 * them, the way `getNormalisedRankings` treats a mandate under
 * `MIN_TENURE_DAYS`.
 *
 * Read off the row rather than recomputed: phase 2 leaves `rank` null for
 * exactly these members among the compared ones (`finaliseWindow`), and a row
 * with no areas is "not yet computed", not "too short".
 */
export function belowExposureFloor(row: {
  areaScores?: { areas: readonly unknown[]; rank: number | null; excused?: boolean }
}): boolean {
  if (row.areaScores === undefined) return false
  // Every day in office on statutory leave: no score at all, which is not a
  // zero to rank at the bottom or difference against (lib/government-score.ts).
  if (row.areaScores.excused === true) return true
  return row.areaScores.areas.length > 0 && row.areaScores.rank === null
}

/**
 * Whether a score row carries a computed percentile score: finalised, with at
 * least one area. Every board that ranks by `totalScore` reads only these.
 *
 * The rest are not zeros. A row with no `areaScores` was last written before
 * ENG-368 and holds a total on the old absolute scale, often in the hundreds —
 * it would lead every board. A row finalised with an empty area list had no
 * phase-1 inputs (or the window no reference) and holds a placeholder 0 — it
 * would be named least active. Both are "not yet computed", which the boards
 * count rather than rank.
 */
export function hasComputedScore(row: { areaScores?: { areas: readonly unknown[] } }): boolean {
  return row.areaScores !== undefined && row.areaScores.areas.length > 0
}

/** Executive offices and the Präsidium, by `governmentOffices.kind`. */
function officeMarkFor(kind: Doc<"governmentOffices">["kind"]): "government" | "praesidium" {
  return kind.startsWith("praesidium") ? "praesidium" : "government"
}

/** A member's office during `[from, to]`, government winning over Präsidium. */
export function officeDuring(
  offices: ReadonlyArray<Doc<"governmentOffices">>,
  from: string,
  to: string,
): OfficeMark {
  let mark: OfficeMark = null
  for (const office of offices) {
    if (office.startDate > to) continue
    if (office.endDate !== null && office.endDate <= from) continue
    const next = officeMarkFor(office.kind)
    if (next === "government") return next
    mark = next
  }
  return mark
}

/** The grouping key for the within-Fraktion comparisons: the party key of
 * lib/parties.ts, so a Fraktion spelled two ways is one group. `null` for a
 * member outside every Fraktion (fraktionslos, a Gruppe such as BSW). */
export function fraktionKey(fraktion: string): string | null {
  const key = partyFor(fraktion).key
  return key === "fraktionslos" || key === "unknown" ? null : key
}

/** Whether `month` lies in the first `PROVISIONAL_MONTHS` of a period that
 * started on `periodStart`, or — for the period row — whether the period is
 * still in its first year as of `asOf`. */
export function isProvisional(periodStart: string | null, running: boolean, asOf: string): boolean {
  if (!running || periodStart === null) return false
  const start = new Date(`${periodStart}T00:00:00Z`)
  start.setUTCMonth(start.getUTCMonth() + PROVISIONAL_MONTHS)
  return asOf < start.toISOString().slice(0, 10)
}

const finaliseResult = v.object({
  scored: v.number(),
  referenceSize: v.number(),
  rankedCount: v.number(),
  slope: v.number(),
  reliability: v.array(v.object({ fraktion: v.string(), value: v.number() })),
})

/**
 * Phase 2 of the percentile score for one (period, window): reads every score
 * row of the window and the roster, and writes `totalScore` and `areaScores`
 * on each row plus one `scoreParameters` row.
 *
 * ## Why one transaction is enough
 *
 * The window's rows (≤ 772, WP20's roster), the roster (the same), the
 * period's offices (~70) and at most two parameter rows: ~1 700 documents
 * read and ≤ 773 written, against limits of 32 000 / 16 000. A month without
 * stored period parameters finalises the period first in the same transaction
 * — ~3 400 read, ~1 550 written — so the order the callers run in cannot
 * leave a month on unfrozen parameters.
 *
 * ## Who is compared with whom
 *
 * The **reference** is the distribution every percentile is taken against:
 * Fraktion members (a Fraktion of at least 10 on the roster) with at least
 * `MIN_REFERENCE_MONTHS` in office in the period (half the month for a month
 * row), no government office and no Präsidium seat in the window, and — while
 * the period runs — sitting. Everyone else is scored *against* it, so office
 * holders, departed and fraktionslos members are on the same scale without
 * moving anyone else's percentile.
 *
 * The **exact rank** is among the compared members at or above the same
 * exposure floor. Below it a member keeps their percentiles but gets `rank:
 * null` and stays off the score boards (`belowExposureFloor`): every area is a
 * rate per month in office, and a fortnight's rate sorts to the top.
 *
 * Rows without phase-1 inputs (written before ENG-368 and not yet recomputed)
 * are set to 0 with an empty area list rather than left at their old
 * absolute-scale total, which would sort above every percentile score. They
 * keep their office mark, and the boards leave them out (`hasComputedScore`).
 */
async function finaliseWindow(
  ctx: MutationCtx,
  wahlperiode: number,
  month: string | null,
  now: number,
): Promise<Infer<typeof finaliseResult>> {
  const window = monthWindow(month)
  const asOf = new Date(now).toISOString().slice(0, 10)
  const [rows, roster, offices, absenceRows] = await Promise.all([
    ctx.db
      .query("activityScores")
      .withIndex("by_wahlperiode_and_month_and_totalScore", (q) =>
        q.eq("wahlperiode", wahlperiode).eq("month", month),
      )
      .collect(),
    periodRoster(ctx, wahlperiode),
    ctx.db
      .query("governmentOffices")
      .withIndex("by_wahlperiode", (q) => q.eq("wahlperiode", wahlperiode))
      .collect(),
    ctx.db
      .query("mandateAbsences")
      .withIndex("by_wahlperiode", (q) => q.eq("wahlperiode", wahlperiode))
      .collect(),
  ])
  const absences = absencesByMember(absenceRows)

  let frozen: { reliability: Record<string, number>; slope: number } | undefined
  if (month !== null) {
    let period = await readParameters(ctx, wahlperiode, null)
    if (period === null) {
      await finaliseWindow(ctx, wahlperiode, null, now)
      period = await readParameters(ctx, wahlperiode, null)
    }
    if (period !== null) {
      frozen = {
        reliability: Object.fromEntries(period.reliability.map((e) => [e.fraktion, e.value])),
        slope: period.slope,
      }
    }
  }

  const everyone = [...roster.values()]
  const running = periodRunning(everyone)
  const periodStart = scoringWindow(everyone.map((mp) => mp.datesInOffice))?.from ?? null
  const provisional = isProvisional(periodStart, running, asOf)
  const compared = rankedMandateIds(everyone, month === null ? null : window)
  const fraktionSize = new Map<string, number>()
  for (const mp of everyone) {
    const key = fraktionKey(mp.fraktion)
    if (key !== null) fraktionSize.set(key, (fraktionSize.get(key) ?? 0) + 1)
  }
  const officesBy = new Map<string, Doc<"governmentOffices">[]>()
  for (const office of offices) {
    const list = officesBy.get(office.mpInternalId) ?? []
    list.push(office)
    officesBy.set(office.mpInternalId, list)
  }

  const minExposure = month === null ? MIN_REFERENCE_MONTHS : MIN_REFERENCE_MONTH_SHARE
  const members: Array<ScoringMember & { government: GovernmentMember | null }> = []
  const unscored: Doc<"activityScores">[] = []
  const offices_ = new Map<string, OfficeMark>()
  const absentIds = new Set<string>()
  for (const row of rows) {
    const mp = roster.get(row.mpInternalId)
    const inputs = row.areaInputs ?? null
    if (mp === undefined || inputs === null || inputs.months <= 0) {
      unscored.push(row)
      continue
    }
    const key = fraktionKey(mp.fraktion)
    const own = officesBy.get(mp.internalId) ?? []
    const office = officeDuring(own, window.from, window.to)
    offices_.set(row.mpInternalId, office)
    const sitting = compared.has(mp.internalId)
    // The government area (ENG-370) needs phase-1 government inputs, which a
    // row recomputed before ENG-370 lacks; it keeps the backbench areas until
    // its next recompute.
    const held = inputs.government
      ? dominantOffice(own, mp.datesInOffice, window.from, window.to, asOf)
      : null
    const government =
      held && inputs.government ? { office: held, inputs: inputs.government } : null
    // A documented absence in the window (lib/absences.ts): scored, but
    // neither part of the reference nor ranked — the short-tenure treatment.
    // Their zeros would otherwise lower the Fraktion mean every colleague's
    // committee and initiatives percentile is taken against.
    const absent = absenceDuring(absences.get(mp.internalId) ?? [], window.from, window.to) !== null
    if (absent) absentIds.add(row.mpInternalId)
    members.push({
      government,
      id: row.mpInternalId,
      // Fraktionslos members and Gruppen share no reference; a key no reference
      // member carries gives them no initiatives area (weight redistributed).
      fraktion: key ?? `none:${mp.fraktion}`,
      inputs,
      inReference:
        key !== null &&
        (fraktionSize.get(key) ?? 0) >= MIN_FRAKTION_REFERENCE &&
        inputs.months >= minExposure &&
        office === null &&
        !absent &&
        sitting,
      office,
      // The exact rank needs the same minimum exposure as the reference: a
      // rate over a fortnight is mostly noise, and would otherwise put a fresh
      // successor at rank 1. See `belowExposureFloor`. An office holder's
      // exposure is the time actually measured — statutory leave in office
      // taken off — or a month mostly on leave ranks a rate over a few days.
      ranked:
        sitting && !absent && rankingExposure(inputs, government?.inputs ?? null) >= minExposure,
    })
  }

  const { scores, parameters } = finaliseMemberScores(members, { frozen, minExposure })
  const rankedCount = members.filter((m) => m.ranked).length
  const inReference = new Map(members.map((m) => [m.id, m.inReference]))
  const byId = new Map(rows.map((row) => [row.mpInternalId, row]))

  for (const score of scores) {
    const row = byId.get(score.id) as Doc<"activityScores">
    await ctx.db.patch(row._id, {
      totalScore: score.totalScore,
      areaScores: {
        areas: score.areas,
        initiatives: score.initiatives,
        office: offices_.get(score.id) ?? null,
        inReference: inReference.get(score.id) ?? false,
        rank: score.rank,
        rankedCount,
        provisional,
        ...(score.government ? { government: score.government } : {}),
        ...(score.excused ? { excused: true } : {}),
        ...(absentIds.has(score.id) ? { absent: true } : {}),
      },
    })
  }
  for (const row of unscored) {
    await ctx.db.patch(row._id, {
      totalScore: 0,
      areaScores: {
        areas: [],
        initiatives: null,
        // Kept even without inputs: `heldOffice` is what keeps a minister or a
        // Präsidium member off the least-active boards, and an incomplete
        // phase 1 must not be what puts them there.
        office: officeDuring(officesBy.get(row.mpInternalId) ?? [], window.from, window.to),
        inReference: false,
        rank: null,
        rankedCount,
        provisional,
      },
    })
  }

  const reliability = Object.entries(parameters.reliability)
    .map(([fraktion, value]) => ({ fraktion, value }))
    .sort((a, b) => a.fraktion.localeCompare(b.fraktion))
  const stored = {
    wahlperiode,
    month,
    reliability,
    slope: parameters.slope,
    chamberRapporteurMean: parameters.chamberRapporteurMean,
    fraktionRapporteurMean: Object.entries(parameters.fraktionRapporteurMean)
      .map(([fraktion, value]) => ({ fraktion, value }))
      .sort((a, b) => a.fraktion.localeCompare(b.fraktion)),
    referenceSize: parameters.referenceSize,
    rankedCount,
    provisional,
    weights: DEFAULT_WEIGHTS,
    computedAt: now,
  }
  const existing = await ctx.db
    .query("scoreParameters")
    .withIndex("by_wahlperiode_and_month", (q) =>
      q.eq("wahlperiode", wahlperiode).eq("month", month),
    )
    .unique()
  if (existing) await ctx.db.patch(existing._id, stored)
  else await ctx.db.insert("scoreParameters", stored)

  return {
    scored: scores.length,
    referenceSize: parameters.referenceSize,
    rankedCount,
    slope: parameters.slope,
    reliability,
  }
}

async function readParameters(ctx: QueryCtx, wahlperiode: number, month: string | null) {
  return await ctx.db
    .query("scoreParameters")
    .withIndex("by_wahlperiode_and_month", (q) =>
      q.eq("wahlperiode", wahlperiode).eq("month", month),
    )
    .unique()
}

/**
 * Phase 2: percentiles, shrinkage, totals and exact ranks for one window.
 *
 * Run after `recomputeScores` has walked the whole roster for the same window
 * — the nightly sweep and the pipeline's `scores` command both do. Idempotent:
 * it reads only stored phase-1 inputs.
 */
export const finaliseScores = internalMutation({
  args: { wahlperiode: v.number(), month: v.union(v.null(), v.string()) },
  returns: finaliseResult,
  handler: async (ctx, args) => await finaliseWindow(ctx, args.wahlperiode, args.month, Date.now()),
})

/**
 * The parameters behind a period's scores — what the method page publishes:
 * r_f per Fraktion, the shrinkage slope, the reference size, whether the
 * period is still provisional. Null before the first finalise.
 */
export const getScoreParameters = query({
  args: { wahlperiode: v.number() },
  returns: v.union(
    v.null(),
    v.object({
      wahlperiode: v.number(),
      reliability: v.array(v.object({ fraktion: v.string(), value: v.number() })),
      slope: v.number(),
      referenceSize: v.number(),
      rankedCount: v.number(),
      provisional: v.boolean(),
      weights: areaWeightsValidator,
      computedAt: v.number(),
    }),
  ),
  handler: async (ctx, args) => {
    const row = await readParameters(ctx, args.wahlperiode, null)
    if (row === null) return null
    return {
      wahlperiode: row.wahlperiode,
      reliability: row.reliability,
      slope: row.slope,
      referenceSize: row.referenceSize,
      rankedCount: row.rankedCount,
      provisional: row.provisional,
      weights: row.weights,
      computedAt: row.computedAt,
    }
  },
})

/**
 * Writes a precomputed score.
 *
 * For the pipeline, which can compute a score offline over data it already
 * holds. `computeScore` is the in-Convex path and the one the cron uses; this
 * exists so a backfill does not have to round-trip every MP through the
 * database to score a period it just ingested.
 *
 * `requireMandate` for the same reason every other ingestion mutation calls it
 * (§7.3): a score naming an MP who is not on the roster has nobody to be a
 * score *of*. It is worse here than elsewhere, though, because this row is not
 * inert — `getRankings` reads the score index directly, so an orphan lands on
 * the public leaderboard, and `mpLabel`'s missing-mandate fallback renders it
 * under its own `internalId` as if that were a name.
 */
export const upsertScore = internalMutation({
  args: activityScoreInput,
  returns: v.object({ id: v.id("activityScores"), created: v.boolean() }),
  handler: async (ctx, args) => {
    await requireMandate(ctx, args.mpInternalId, args.wahlperiode)
    const existing = await ctx.db
      .query("activityScores")
      .withIndex("by_mpInternalId_and_wahlperiode_and_month", (q) =>
        q
          .eq("mpInternalId", args.mpInternalId)
          .eq("wahlperiode", args.wahlperiode)
          .eq("month", args.month),
      )
      .unique()
    return await upsertRow(ctx, "activityScores", existing, args, Date.now(), {
      touchUpdatedAt: true,
    })
  },
})

// --- public queries -------------------------------------------------------

/** One MP's scores: the period total, and every month with one. */
export const getScores = query({
  args: {
    mpInternalId: v.string(),
    wahlperiode: v.number(),
    month: v.optional(v.union(v.null(), v.string())),
  },
  returns: v.array(activityScoreDoc),
  handler: async (ctx, args) => {
    const rows =
      args.month === undefined
        ? await ctx.db
            .query("activityScores")
            .withIndex("by_mpInternalId_and_wahlperiode_and_month", (q) =>
              q.eq("mpInternalId", args.mpInternalId).eq("wahlperiode", args.wahlperiode),
            )
            .collect()
        : await ctx.db
            .query("activityScores")
            .withIndex("by_mpInternalId_and_wahlperiode_and_month", (q) =>
              q
                .eq("mpInternalId", args.mpInternalId)
                .eq("wahlperiode", args.wahlperiode)
                .eq("month", args.month ?? null),
            )
            .collect()
    return rows.map(toScoreDoc)
  },
})

/**
 * The leaderboard: highest scores first.
 *
 * Read straight off `by_wahlperiode_and_month_and_totalScore` in descending
 * order. Sorting in memory would mean collecting all 630 MPs to return ten, and
 * would break the moment the roster outgrew one transaction's read limit.
 *
 * The scores are the stored ones, under default weights. A signed-in user's
 * custom weights re-rank in the browser from each row's `scoreBreakdown`, which
 * carries the raw counts — see `rescore` in lib/scoring.ts. Storing a ranking
 * per user would mean recomputing 630 rows per weight change.
 */
export const getRankings = query({
  args: {
    wahlperiode: v.number(),
    month: v.union(v.null(), v.string()),
    limit: v.optional(v.number()),
    /**
     * Which end of the board to read. `"desc"` (the default) is the top;
     * `"asc"` is the bottom, which the home page shows beside it.
     *
     * An argument rather than a second query, because it is one word of
     * difference against the same index — `by_wahlperiode_and_month_and_totalScore`
     * is ordered, so both ends are a `.take()` off it and neither reads the
     * 630 rows in between. A `getBottomRankings` would be this function
     * copied, and the copy is how the two ends come to disagree about whether
     * an unscored MP is included.
     *
     * ⚠ The two ends are **not** symmetric in what they claim. The top of a
     * leaderboard needs no caveat; the bottom is read as an accusation, and
     * the score measures *recorded* activity only — committee deliberation and
     * constituency work leave almost no machine-readable trace, and a member
     * holding government office is doing different work rather than less. The
     * UI must carry that caveat beside the section; `home.bottomMPsCaveat` is
     * it. This query returns the number, not the reading of it.
     */
    direction: v.optional(v.union(v.literal("asc"), v.literal("desc"))),
    /**
     * Leave out every member the board could not fairly name at its bottom:
     * a mandate that does not cover the whole scoring window, or no DIP person
     * identity. See `hasFullDataBasis` in lib/tenure.ts for the rule and why.
     *
     * Opt-in rather than implied by `direction: "asc"`, because the pipeline
     * scripts (`score-period.py`, `verify-backfill.py`) read both ends of this
     * index to *count* scored rows, and a filtered end would undercount them.
     * The home page's bottom board passes it; nothing else needs to.
     */
    requireFullDataBasis: v.optional(v.boolean()),
    /**
     * Leave out members who left the Bundestag during a period that is still
     * running — `rankedMandates` in lib/tenure.ts, the rule every board on
     * /rankings and the group means apply. A no-op for a closed period, which
     * compares every mandate.
     *
     * Opt-in for the reason `requireFullDataBasis` is: the pipeline scripts
     * count scored rows through this query, and a departed member's score row
     * is still a scored row. Both home boards pass it, in both directions —
     * a departed member is not part of the comparison at either end.
     *
     * It also leaves out members below the exposure floor — finalised but
     * without an exact rank (`belowExposureFloor`): a successor two weeks in
     * office has a per-month rate that is mostly noise, and it sorts to the
     * top. Same reason, same opt-in: not part of the comparison.
     */
    sittingOnly: v.optional(v.boolean()),
  },
  returns: v.array(
    v.object({
      rank: v.number(),
      mpInternalId: v.string(),
      name: v.string(),
      fraktion: v.string(),
      /** `Direktwahl` or `Landesliste`, joined from the roster by `mpLabel` so
       * `MPCard` can badge the mandate type without a query per card — the same
       * economy `dissent` below is joined for. Null where the mandate could not
       * be resolved, which is not the same as a list seat; see `mandateType`. */
      electionMethod: v.union(v.null(), v.string()),
      ...photoFields,
      totalScore: v.number(),
      scoreBreakdown,
      /** The four area percentiles behind `totalScore`, the office badge and
       * the exact rank — absent until the period has been finalised. */
      areaScores: v.optional(areaScores),
      /**
       * This MP's period-wide dissent, or null where none has been computed.
       *
       * Joined here so `MPCard` can carry its badge without a query per card —
       * the cost that keeps the heatmap opt-in. One indexed lookup per row,
       * beside the `mpLabel` this loop already does, and the slice is a
       * `.take()` rather than the roster.
       *
       * Null is not zero: a member the backfill has not reached has no tally,
       * and the badge renders nothing for both — see `isNotableDissenter` in
       * lib/dissent.ts, which is where that collapse is decided rather than
       * here.
       */
      dissent: v.union(v.null(), v.object({ dissents: v.number(), ballotsCast: v.number() })),
    }),
  ),
  handler: async (ctx, args) => {
    const limit = pageLimit(args.limit, 50)
    const ordered = ctx.db
      .query("activityScores")
      .withIndex("by_wahlperiode_and_month_and_totalScore", (q) =>
        q.eq("wahlperiode", args.wahlperiode).eq("month", args.month),
      )
      .order(args.direction === "asc" ? "asc" : "desc")

    let rows: Doc<"activityScores">[]
    if (args.requireFullDataBasis === true || args.sittingOnly === true) {
      // The window, the crosswalk test and whether the period is still running
      // are properties of the whole period, so the whole roster is read once —
      // one indexed range, bounded by the roster (≤772 rows) like every
      // whole-period board in convex/rankings.ts.
      const [roster, absenceRows] = await Promise.all([
        periodRoster(ctx, args.wahlperiode),
        ctx.db
          .query("mandateAbsences")
          .withIndex("by_wahlperiode", (q) => q.eq("wahlperiode", args.wahlperiode))
          .collect(),
      ])
      const absences = absencesByMember(absenceRows)
      const window = monthWindow(args.month)
      const everyone = [...roster.values()]
      const eligible =
        args.requireFullDataBasis === true
          ? fullDataBasis(everyone, args.month === null ? null : monthWindow(args.month))
          : () => true
      const compared =
        args.sittingOnly === true
          ? rankedMandateIds(everyone, args.month === null ? null : monthWindow(args.month))
          : null
      // Walked lazily off the index and stopped at `limit` kept rows, so the
      // score reads are the excluded members passed over plus the page —
      // never more than one score row per roster member.
      rows = []
      for await (const row of ordered) {
        const mp = roster.get(row.mpInternalId)
        if (mp === undefined || !eligible(mp)) continue
        // Government office holders and the Präsidium do different work rather
        // than less, so the least-active board never names them (ENG-369).
        // They stay on every other board, with their badge.
        if (args.requireFullDataBasis === true && heldOffice(row)) continue
        if (compared !== null && !compared.has(mp.internalId)) continue
        if (compared !== null && belowExposureFloor(row)) continue
        // A documented absence (lib/absences.ts) is not ranked at either end,
        // and above all never named least active. Read off the table as well
        // as the finalised flag, so a new entry applies before the rescore.
        if (
          hasDocumentedAbsence(row) ||
          absenceDuring(absences.get(row.mpInternalId) ?? [], window.from, window.to) !== null
        ) {
          continue
        }
        // A board of activity scores ranks computed scores only: an old
        // absolute total would lead it, a placeholder 0 would be named least
        // active (`hasComputedScore`). Both filtered reads are those boards.
        if (!hasComputedScore(row)) continue
        rows.push(row)
        if (rows.length >= limit) break
      }
    } else {
      rows = await ordered.take(limit)
    }

    const ranked = []
    for (const [index, row] of rows.entries()) {
      const mp = await mpLabel(ctx, row.mpInternalId, args.wahlperiode)
      const tally = await ctx.db
        .query("dissentTallies")
        .withIndex("by_mpInternalId_and_wahlperiode", (q) =>
          q.eq("mpInternalId", row.mpInternalId).eq("wahlperiode", args.wahlperiode),
        )
        .unique()
      ranked.push({
        // Position within what was asked for, in both directions: read
        // ascending, rank 1 is the lowest score. Numbering the bottom five
        // 626…630 would be a claim about the size of the board that this
        // query — which takes a slice and never counts the rest — cannot
        // make, and it would be wrong for every MP the sweep has not scored.
        rank: index + 1,
        mpInternalId: row.mpInternalId,
        name: mp.name,
        fraktion: mp.fraktion,
        electionMethod: mp.electionMethod,
        photoUrl: mp.photoUrl,
        photoCredit: mp.photoCredit,
        totalScore: row.totalScore,
        scoreBreakdown: row.scoreBreakdown,
        ...(row.areaScores !== undefined ? { areaScores: row.areaScores } : {}),
        dissent:
          tally === null ? null : { dissents: tally.dissents, ballotsCast: tally.ballotsCast },
      })
    }
    return ranked
  },
})

/**
 * One MP's activity month by month — what the trend charts draw.
 *
 * ## Why this is not `getScores` filtered in the browser
 *
 * `getScores` returns the stored rows as they are, period total included, and
 * that is right for the score panel, which wants exactly one of them. A chart
 * wants three things that query cannot give it:
 *
 *  - **The period row excluded.** It is a total, not a month, and plotting it
 *    alongside the monthly rows would draw one bar taller than the rest of the
 *    chart put together — the sum of the series, rendered as a member of it.
 *  - **Ballot positions per month.** `activityScores` stores
 *    `voteParticipationRate`, a 0…1 share, which cannot be taken apart into the
 *    yes/no/abstain/absent bars the vote chart stacks. Those come from
 *    `voteTallyByMonth`, which reads the ballots themselves.
 *  - **Months with ballots but no score row.** See below — the two sources
 *    disagree about which months exist, and the union is the honest answer.
 *
 * ## The two sources, and why months are unioned rather than joined
 *
 * `startNightlySweep` recomputes the *current* calendar month and the period
 * total, nothing else (convex/scoreSweep.ts explains why: an older month's
 * inputs change only on a retroactive amendment). So a deployment whose backfill
 * never called `POST /api/pipeline/scores/recompute` per month has score rows
 * for one month and ballots for four years.
 *
 * Joining on the score rows would silently drop every ballot in those months and
 * draw a voting record that starts the month the sweep first ran. So the months
 * are unioned: a month with ballots and no score contributes its bars with zero
 * counts elsewhere, which is what the sources actually say. `scored` marks which
 * is which, so the UI can state it rather than presenting a gap in the score line
 * as a quiet month.
 *
 * ## Read cost
 *
 * One indexed range over this MP's score rows — ~48 for a whole Wahlperiode —
 * plus `voteTallyByMonth`'s scan of their vote records. Both are bounded by the
 * corpus rather than by a limit, and §4.4 is why that is safe: named ballots
 * number ~1 015 in the Bundestag's entire history. Deliberately per-MP; the
 * chamber-wide form of this question would not be.
 */
export const getMonthlyScoresByMP = query({
  args: { mpInternalId: v.string(), wahlperiode: v.number() },
  returns: v.array(
    v.object({
      /** Zero-padded `YYYY-MM`. Never null: the period total is excluded, and
       * a chart's x-axis has no place to put it. */
      month: v.string(),
      motionCount: v.number(),
      speechCount: v.number(),
      speechWordCount: v.number(),
      questionCount: v.number(),
      reportCount: v.number(),
      committeeCount: v.number(),
      billSponsorshipCount: v.number(),
      voteParticipationRate: v.number(),
      totalScore: v.number(),
      /** Named ballots this month, by position — the stacked bar's segments.
       * `absent` is carried rather than dropped for the reason §4.1 separates
       * it from `abstain`: a month an MP missed and a month with no ballot are
       * opposite claims. */
      voteYes: v.number(),
      voteNo: v.number(),
      voteAbstain: v.number(),
      voteInvalid: v.number(),
      voteAbsent: v.number(),
      /** Whether a score row exists for this month. False means the sweep has
       * not run for it — see the header. A zero score on an unscored month is
       * an absence of computation, not a measurement of idleness, and the UI
       * has to be able to tell the reader which. */
      scored: v.boolean(),
      /** Every day in office this month was statutory leave (ENG-370): scored
       * as nothing rather than as zero, which the chart has to say. */
      excused: v.boolean(),
      /** A documented absence overlaps the month (`mandateAbsences`): the
       * score stands but measures time the member could not attend. */
      absent: v.boolean(),
    }),
  ),
  handler: async (ctx, args) => {
    const [rows, ballots] = await Promise.all([
      ctx.db
        .query("activityScores")
        .withIndex("by_mpInternalId_and_wahlperiode_and_month", (q) =>
          q.eq("mpInternalId", args.mpInternalId).eq("wahlperiode", args.wahlperiode),
        )
        .collect(),
      voteTallyByMonth(ctx, args.mpInternalId, args.wahlperiode),
    ])

    // The period total is the `month: null` row (see this file's header), and it
    // is a sum of the rest — not a point on the axis.
    //
    // Built with an explicit key/value type and a loop rather than
    // `new Map(rows.filter(…).map(…))`: inferring a `Map` from an array of
    // two-element arrays needs the callback to return a *tuple*, and TypeScript
    // widens it to `(string | Doc)[]` unless the target type says otherwise —
    // so the map infers as `Map<{}, {}>` and every field read below becomes an
    // error on `{}`. Stating the type is what makes `scored.get(month)` come
    // back as the row it is.
    const scored = new Map<string, Doc<"activityScores">>()
    for (const row of rows) {
      if (row.month !== null) scored.set(row.month, row)
    }

    const months = [...new Set([...scored.keys(), ...ballots.keys()])].sort()
    return months.map((month) => {
      const row = scored.get(month)
      const votes = ballots.get(month) ?? { yes: 0, no: 0, abstain: 0, invalid: 0, absent: 0 }
      return {
        month,
        motionCount: row?.motionCount ?? 0,
        speechCount: row?.speechCount ?? 0,
        speechWordCount: row?.speechWordCount ?? 0,
        questionCount: row?.questionCount ?? 0,
        reportCount: row?.reportCount ?? 0,
        committeeCount: row?.committeeCount ?? 0,
        billSponsorshipCount: row?.billSponsorshipCount ?? 0,
        voteParticipationRate: row?.voteParticipationRate ?? 0,
        // A row last finalised before ENG-368 carries a total on the old
        // absolute scale, which cannot share an axis with percentile scores:
        // its counts stand, its score is "not computed" until recomputed.
        totalScore: row?.areaScores !== undefined ? row.totalScore : 0,
        voteYes: votes.yes,
        voteNo: votes.no,
        voteAbstain: votes.abstain,
        voteInvalid: votes.invalid,
        voteAbsent: votes.absent,
        scored: row?.areaScores !== undefined,
        excused: row?.areaScores?.excused === true,
        absent: row?.areaScores?.absent === true,
      }
    })
  },
})

// The default weights used to be served from here; they are imported directly
// from `lib/scoring.ts` by every consumer (the settings sliders, the
// per-profile score panel, the /about page), so no server round-trip is
// warranted for a compile-time constant. Removed to keep one source of truth.
