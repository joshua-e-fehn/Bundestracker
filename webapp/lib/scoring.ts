/**
 * The activity score: what it counts, how it weighs it, and what it refuses to
 * claim.
 *
 * ⚠ Two scores live here during the ENG-368 transition. The first half is the
 * legacy seven-component absolute score, which the profile panel, the weight
 * sliders and the feed still render until the stacked UI change replaces them.
 * The second half is the percentile score that `totalScore` now stores.
 *
 * Deliberately outside `convex/`, because both sides need it: the daily cron
 * stores a score under the default weights, and a signed-in user re-weights
 * their own view live in the browser (`userPreferences.customWeights`) rather
 * than round-tripping per slider keystroke. Two implementations of one formula
 * would drift, and the drift would look like a bug in the data.
 *
 * ## What the score is not
 *
 * Bundestracker's premise is that every figure is backed by a Bundestag record
 * (AGENTS.md), and weighting is unavoidably editorial — some choice has to be
 * made for the default view. So it is explicit, adjustable, and shown beside
 * its components rather than presented as a verdict; that is what storing
 * `scoreBreakdown` buys.
 *
 * Three limits are structural rather than provisional, no weighting fixes
 * them, and they belong in the UI rather than only here:
 *
 *  - **Vote participation covers named ballots only** — roughly 1 015 in the
 *    Bundestag's history (§4.4). Every other vote is a show of hands with no
 *    per-MP record in existence.
 *  - **Committee work is current-period only.** All 1 744 committee entries in
 *    the dump belong to WP21, by design (§6.4), so for an earlier period
 *    `committeeCount` is 0 because nothing was published — not because nobody
 *    sat on a committee.
 *  - **Speech volume is words, not speeches.** Question time fragments a
 *    minister's turn into dozens of replies, ranking Robert Habeck 36 speeches
 *    above Olaf Scholz for saying 25 % less (§5.2).
 */

/** The seven inputs to a score. `convex/schema.ts` builds its `scoreWeights`
 * and `scoreBreakdown` validators from this list, so adding a component here is
 * a type error there until the schema is updated too. */
export const SCORE_COMPONENTS = [
  "motions",
  "speeches",
  "questions",
  "reports",
  "voteParticipation",
  "committees",
  "billSponsorships",
] as const

export type ScoreComponent = (typeof SCORE_COMPONENTS)[number]

export type ScoreWeights = Record<ScoreComponent, number>

/** What each component measures, before weighting. */
export type ScoreInputs = Record<ScoreComponent, number>

export type ScoreBreakdown = Record<
  ScoreComponent,
  { raw: number; weight: number; weighted: number }
>

/**
 * Default weights.
 *
 * The units differ by component, so these are not a ranking of what matters —
 * they are the conversion factors that put seven different measures on one
 * scale. `speeches` is per *word* and the rest are per *record*, which is why
 * it is three orders of magnitude smaller: at 0.01, a 1 500-word speech scores
 * 15, roughly one substantial debate contribution against three written
 * questions. `voteParticipation` is a 0…1 rate scaled to 100 so full
 * attendance is worth about as much as twenty questions.
 *
 * Nothing here is derived from the sources; it is a starting point the user can
 * override, which is what `customWeights` is for.
 */
export const DEFAULT_WEIGHTS: ScoreWeights = {
  motions: 5,
  speeches: 0.01,
  questions: 3,
  reports: 4,
  voteParticipation: 100,
  committees: 2,
  billSponsorships: 5,
}

/**
 * Buckets an `aktivitaetsart` — the DIP activity kind — into a score component.
 *
 * ⚠ `aktivitaetsart` is an open string, not an enum. §3.5 of the research is
 * explicit: the OpenAPI spec types it as a bare `string`, publishes no value
 * list, and offers no catalogue endpoint, and the values seen in research came
 * from a few hundred sampled records out of 80 537. So this cannot be a total
 * mapping, and the failure mode of pretending otherwise is the bad one — an
 * unrecognised value silently contributing nothing means a whole class of
 * parliamentary work vanishes from every MP's score with no error anywhere.
 *
 * Hence `other`: unrecognised kinds are counted and surfaced (see
 * `convex/activities.ts:listUnrecognisedActivityKinds`) rather than dropped, so
 * a new activity kind shows up as a question to answer instead of as a number
 * quietly going down. Matching is substring-based and case-folded for the same
 * reason — `Rede (zu Protokoll gegeben)` should bucket with `Rede`.
 */
export type ActivityBucket = ScoreComponent | "other"

export function bucketFor(aktivitaetsart: string): ActivityBucket {
  const kind = aktivitaetsart.toLowerCase()

  // Order matters, and this first case is why. A `Zwischenfrage` is a spoken
  // intervention during someone else's speech — §5.2 counts the intervener's
  // own words — so it belongs with speeches, not with the written Anfragen.
  // Checked before `anfrage` because it contains it as a substring.
  if (kind.includes("zwischenfrage") || kind.includes("kurzintervention")) return "speeches"

  // `Kleine Anfrage` and `Große Anfrage`: written questions the government must
  // answer. §3.5 shows these dominate the activity feed.
  if (kind.includes("anfrage")) return "questions"

  // `Rede`, `Rede (zu Protokoll gegeben)` — a written speech submitted for the
  // record, §5.2 — and `Schriftliche Erklärung gem. § 31 Geschäftsordnung BT`
  // (the canonical DIP wording; `§ 31 GO BT` is what this repo *used* to
  // record, but it never matched a real record, §5.1).
  if (kind.includes("rede") || kind.includes("erklärung")) return "speeches"

  if (kind.includes("antrag") || kind.includes("entschließung")) return "motions"
  if (kind.includes("gesetzentwurf")) return "billSponsorships"
  if (kind.includes("bericht")) return "reports"

  return "other"
}

/** Weights, with any missing component falling back to its default. Accepts the
 * `null` that `customWeights` stores for "no override". */
export function resolveWeights(custom: Partial<ScoreWeights> | null | undefined): ScoreWeights {
  if (!custom) return DEFAULT_WEIGHTS
  const resolved = { ...DEFAULT_WEIGHTS }
  for (const component of SCORE_COMPONENTS) {
    const value = custom[component]
    // `Number.isFinite` rather than `!= null`: a NaN or Infinity reaching this
    // makes `totalScore` NaN, which then sorts unpredictably in the rankings
    // index and cannot be fixed by any later write.
    if (typeof value === "number" && Number.isFinite(value)) {
      resolved[component] = value
    }
  }
  return resolved
}

/**
 * The formula: a weighted sum, with every term retained.
 *
 * Linear on purpose. A curve — diminishing returns on speech volume, say —
 * would be defensible but it would also be an opinion the user cannot see, and
 * the whole point of storing `breakdown` is that a total can be taken apart.
 */
export function computeScore(
  inputs: ScoreInputs,
  weights: ScoreWeights = DEFAULT_WEIGHTS,
): { totalScore: number; breakdown: ScoreBreakdown } {
  const breakdown = {} as ScoreBreakdown
  let totalScore = 0
  for (const component of SCORE_COMPONENTS) {
    const raw = inputs[component]
    const weight = weights[component]
    const weighted = raw * weight
    breakdown[component] = { raw, weight, weighted }
    totalScore += weighted
  }
  // Rounded to two places: the rankings index sorts on this, and an unrounded
  // float makes two identical scores order arbitrarily on the last bit.
  return { totalScore: Math.round(totalScore * 100) / 100, breakdown }
}

/** Recomputes a stored total under different weights, from its own breakdown.
 * This is what the browser calls as a weight slider moves — the raw counts are
 * already in the document, so no query is needed. */
export function rescore(
  breakdown: ScoreBreakdown,
  weights: ScoreWeights,
): { totalScore: number; breakdown: ScoreBreakdown } {
  const inputs = {} as ScoreInputs
  for (const component of SCORE_COMPONENTS) {
    inputs[component] = breakdown[component].raw
  }
  return computeScore(inputs, weights)
}

/**
 * The components fed only by DIP `/aktivitaet`, which reaches a mandate through
 * `mps.dipPersonId` alone (pipeline `MPResolver.from_dip_person_id`). Speeches
 * join on the Stammdaten id and votes on the printed name, so neither depends
 * on the DIP crosswalk and neither belongs here.
 */
export const DIP_PERSON_COMPONENTS = [
  "motions",
  "questions",
  "reports",
  "billSponsorships",
] as const satisfies readonly ScoreComponent[]

/**
 * Whether a mandate's DIP-sourced figures may be missing rather than zero.
 *
 * True only when *both* hold: no DIP person id is stored, and not one DIP
 * record is attached. The column alone is not enough. Until ENG-334, every
 * roster re-post from a resolver that had not run the crosswalk wrote
 * `dipPersonId: null`, and in production that blanked the column for whole
 * closed periods whose activities were attached correctly at ingest (688 of
 * 700 WP20 mandates carry DIP records with a null id, measured 2026-12-04),
 * and rows stay blank until the crosswalk is re-run for them. A record
 * attached to the mandate proves the crosswalk resolved it; only when there is
 * none is "unlinked" a live explanation for the zeros.
 */
export function dipIdentityGap(
  dipPersonId: string | null | undefined,
  breakdown: ScoreBreakdown,
): boolean {
  if (dipPersonId) return false
  return DIP_PERSON_COMPONENTS.every((component) => breakdown[component].raw === 0)
}

import type { GovernmentInputs } from "./government-score"
import { competitionRanks } from "./ranking"

// ===========================================================================
// The percentile score (ENG-368, ENG-369)
// ===========================================================================
//
// An MP's score is the weighted mean of where they stand, per month in office,
// in four areas of recorded parliamentary work — Reden, Ausschussarbeit,
// Eigene Initiativen, Abstimmungen — each a mid-rank percentile ("more active
// than X % of the reference set"). The construction and every constant below
// come from the 2026-12 weighting study (report-weights.md v4, §2.2, §3.1–3.4,
// §10); its reference implementation is `weights-work/scripts/v4_lib.py` with
// `areas.py` (`Rec`), `f2_eval.py` (`kelley_parts`, `sb`) and `lib.py`
// (`pct_against`). lib/scoring.parity.test.ts pins this code to numbers that
// implementation prints.
//
// Two phases, because percentiles need the whole roster:
//
//  1. Per MP, per window: raw counts (`AreaInputs`), in the batched
//     `recomputeScores` slices, which cannot see anyone else.
//  2. Per (period, window), once: reference set, Fraktion means, percentiles,
//     reliability shrinkage of initiatives, total and exact rank
//     (`finaliseAreaScores`). ~630–800 rows — one transaction.
//
// A signed-in user re-weights the *stored* area percentiles (`reweight`);
// r_f and b stay frozen per period at the default weights (§10.2).
//
// What the score cannot see — constituency work, the Fraktion's working
// groups, talks with ministries — leaves no per-person public record (§6.1).

// --- areas and weights -----------------------------------------------------

/** The four areas, in display order. */
export const SCORE_AREAS = ["speaking", "committee", "initiatives", "voting"] as const

export type ScoreArea = (typeof SCORE_AREAS)[number]

export type AreaWeights = Record<ScoreArea, number>

/**
 * The default weighting: Speaking 35 · Committee work 40 · Own initiatives 20 ·
 * Voting 5.
 *
 * ⚠ A **value judgement**, published as one. It follows estimated working
 * effort per area (§6.3); the study found that no weighting can be shown to be
 * politically neutral across governments (§0, §5.2). Voting stays small on
 * purpose: participation is compressed near 100 %, so its percentile amplifies
 * tiny differences, and the coalition attends more because the majority needs
 * it (§3.4, §4.4).
 */
export const DEFAULT_AREA_WEIGHTS: AreaWeights = {
  speaking: 35,
  committee: 40,
  initiatives: 20,
  voting: 5,
}

// --- constants of the construction ----------------------------------------

/** Days per month for every per-month rate: 365.25 / 12. */
export const MONTH_DAYS = 30.4375

/**
 * Committee credit for a full-committee chair, in rapporteurships per month,
 * added **after** the Fraktion scaling so every chair gets the same credit.
 * It is the measured shortfall of chairs against plain full members in those
 * scaled units (`f2_eval.py` `chair_credit_scaled`, §3.2c). Chairing replaces
 * rapporteur work; without the credit the 18 WP21 chairs average the 35th
 * committee percentile.
 */
export const CHAIR_CREDIT = 0.1246

/** A period row joins the reference set only after this many months in office. */
export const MIN_REFERENCE_MONTHS = 6

/** A month row joins that month's reference only with at least this share of
 * the month in office. Half a month is the shortest exposure whose per-month
 * rate is not mostly noise from the scaling. */
export const MIN_REFERENCE_MONTH_SHARE = 0.5

/** Below this many reference members a Fraktion's rapporteur mean is too noisy
 * to divide by, and the chamber mean is used instead (`Rec.prep`). */
export const MIN_FRAKTION_REFERENCE = 10

/** Initiatives are labelled "geschätzt" when r_f is below this. */
export const ESTIMATED_BELOW = 0.8

/** A period's initiative values are "vorläufig" for its first year: early on,
 * r_f is noisy (WP20 SPD 0.20–0.26 after 3–12 months, `v4_extra.py` Y4). */
export const PROVISIONAL_MONTHS = 12

/** DIP activity kinds that earn 1/N initiative credit per co-signed document. */
export const INITIATIVE_DOCUMENT_KINDS: ReadonlySet<string> = new Set([
  "Kleine Anfrage",
  "Große Anfrage",
  "Antrag",
  "Entschließungsantrag",
  "Änderungsantrag",
  "Gesetzentwurf",
])

/** An individual question — written, oral or Regierungsbefragung — earns 1.
 * `Zusatzfrage` (supplementary) earns 0: it is cheap to multiply (§3.3). */
export const INDIVIDUAL_QUESTION_KIND = "Frage"

/** A rapporteurship — the committee-work signal (§3.2a). Not an initiative. */
export const RAPPORTEUR_KIND = "Berichterstattung"

/** The initiative credit one DIP activity earns its MP, or 0.
 *
 * `signerCount` is the co-signer N Convex maintains (`refreshSignerCounts`);
 * absent until the activity stream is re-read, which counts as a sole author
 * rather than as nothing. A Bundesrat record is never Bundestag work. */
export function initiativeCredit(row: {
  aktivitaetsart: string
  signerCount?: number | null
  chamber?: "BT" | "BR" | null
}): number {
  if (row.chamber === "BR") return 0
  if (row.aktivitaetsart === INDIVIDUAL_QUESTION_KIND) return 1
  if (!INITIATIVE_DOCUMENT_KINDS.has(row.aktivitaetsart)) return 0
  const n = row.signerCount
  return 1 / (typeof n === "number" && Number.isFinite(n) && n >= 1 ? n : 1)
}

/** Whether a DIP activity is a Bundestag rapporteurship. */
export function isRapporteurship(row: {
  aktivitaetsart: string
  chamber?: "BT" | "BR" | null
}): boolean {
  return row.chamber !== "BR" && row.aktivitaetsart === RAPPORTEUR_KIND
}

/** Whether a speech segment was delivered aloud. A row ingested before ENG-364
 * has no `zuProtokoll` and counts as delivered. Every `segmentKind` counts:
 * Fragestunde and Regierungsbefragung exchanges *are* delivered speech. */
export function isDelivered(row: { zuProtokoll?: boolean }): boolean {
  return row.zuProtokoll !== true
}

/** Whether a ballot was excused for statutory leave, from the sheet's
 * `Bemerkung`. Such a ballot is removed from numerator and denominator (§3.4). */
export function isStatutoryLeave(remark: string | null | undefined): boolean {
  if (!remark) return false
  const folded = remark.toLowerCase()
  return folded.includes("mutterschutz") || folded.includes("geburt eines kindes")
}

/** Full-committee chair roles. Deputies and Obleute get no credit (§3.2c). */
const CHAIR_ROLES: ReadonlySet<string> = new Set(["Vorsitzender", "Vorsitzende"])

/**
 * Subcommittees and commissions stored under `committeeMemberships`.
 *
 * Stammdaten files them as `Unterausschuss` / `Enquete-Kommission`, but the
 * table keeps only the name, so they are recognised by it: every WP21
 * subcommittee is `UA …` or one of these three. A subcommittee chair does
 * *more* rapporteur work than a plain member, so there is no shortfall to
 * credit (§3.2c).
 */
const SUBCOMMITTEE_NAMES: ReadonlySet<string> = new Set([
  "Kinderkommission",
  "Rechnungsprüfungsausschuss",
  "Wahlprüfungsausschuss",
])

export function isFullCommitteeChair(seat: {
  committeeName: string
  role: string | null
}): boolean {
  if (seat.role === null || !CHAIR_ROLES.has(seat.role.trim())) return false
  const name = seat.committeeName.trim()
  if (name.startsWith("UA ") || name.startsWith("Enquete")) return false
  return !SUBCOMMITTEE_NAMES.has(name)
}

// --- time in office --------------------------------------------------------

const MS_PER_DAY = 86_400_000

function dayNumber(iso: string): number {
  return Math.floor(Date.parse(`${iso.slice(0, 10)}T00:00:00Z`) / MS_PER_DAY)
}

function isoOf(day: number): string {
  return new Date(day * MS_PER_DAY).toISOString().slice(0, 10)
}

/**
 * Days in office inside `[from, to]` (both inclusive), and how they split
 * between odd and even calendar months — the split the reliability of
 * initiatives is estimated on.
 *
 * The mandate's own end is exclusive, as in lib/tenure.ts `sitsOn`: a seat
 * handed over on a date belongs to the successor from that date. An open
 * mandate runs to `asOf` inclusive.
 */
export function daysInOffice(
  span: { start: string; end: string | null } | null | undefined,
  from: string,
  to: string,
  asOf: string,
): { days: number; odd: number; even: number } {
  if (!span) return { days: 0, odd: 0, even: 0 }
  const first = Math.max(dayNumber(span.start), dayNumber(from))
  const endExclusive = span.end === null ? dayNumber(asOf) + 1 : dayNumber(span.end)
  const last = Math.min(endExclusive - 1, dayNumber(to))
  if (!(last >= first)) return { days: 0, odd: 0, even: 0 }
  let odd = 0
  let even = 0
  // Walk month by month rather than day by day: a period is ~1 500 days.
  let cursor = first
  while (cursor <= last) {
    const iso = isoOf(cursor)
    const year = Number(iso.slice(0, 4))
    const month = Number(iso.slice(5, 7))
    const nextMonth = Math.floor(Date.UTC(year, month, 1) / MS_PER_DAY)
    const chunkEnd = Math.min(nextMonth - 1, last)
    const days = chunkEnd - cursor + 1
    if (month % 2 === 1) odd += days
    else even += days
    cursor = chunkEnd + 1
  }
  return { days: odd + even, odd, even }
}

/**
 * Days of a calendar month `YYYY-MM` that have happened by `asOf` — the whole
 * month once it is over. A month row's exposure is the share of *these* days
 * in office, so the running month compares members on the days it has had
 * rather than putting everyone at a fraction of a month.
 */
export function elapsedDaysInMonth(month: string, asOf: string): number {
  const [year, index] = month.split("-").map(Number)
  const length = new Date(Date.UTC(year, index, 0)).getUTCDate()
  if (asOf.slice(0, 7) !== month) return asOf.slice(0, 7) > month ? length : 0
  return Math.min(length, Number(asOf.slice(8, 10)))
}

/** Whether a date falls in an odd calendar month. */
export function isOddMonth(iso: string): boolean {
  return Number(iso.slice(5, 7)) % 2 === 1
}

// --- phase 1: raw inputs ---------------------------------------------------

/**
 * One MP's raw counts for one window — what phase 1 stores on the score row.
 *
 * `months` is the exposure every rate divides by: days in office / 30.4375 for
 * the period row, and the share of the calendar month in office for a month
 * row. The odd/even halves are filled on the period row only; a month row
 * reuses the period's frozen reliability.
 */
export type AreaInputs = {
  months: number
  /** Delivered words: every segment kind, minus zu Protokoll / §31 text. */
  speakWords: number
  /** DIP `Berichterstattung` records in the Bundestag. */
  rapporteurships: number
  /** Chair of a full committee during the window. */
  chair: boolean
  /** Σ 1/N over co-signed documents + 1 per individual `Frage`. */
  initCredit: number
  initOdd: number
  initEven: number
  monthsOdd: number
  monthsEven: number
  /** Named ballots cast / eligible, statutory leave removed from both. */
  votesCast: number
  votesEligible: number
  /** Executive office inputs (ENG-370), only for a member who held executive
   * office in the window — lib/government-score.ts. */
  government?: GovernmentInputs
}

// --- percentiles and reliability ------------------------------------------

/** Ascending copy, for `pctAgainst`. */
export function sortedAscending(values: readonly number[]): number[] {
  return [...values].sort((a, b) => a - b)
}

function lowerBound(sorted: readonly number[], value: number): number {
  let lo = 0
  let hi = sorted.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (sorted[mid] < value) lo = mid + 1
    else hi = mid
  }
  return lo
}

function upperBound(sorted: readonly number[], value: number): number {
  let lo = 0
  let hi = sorted.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (sorted[mid] <= value) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * Mid-rank percentile of `value` against an ascending reference: the share
 * strictly below plus half the ties, in [0, 100] (`lib.py` `pct_against`).
 * A value equal to the whole reference is 50, not 0 or 100.
 */
export function pctAgainst(sortedRef: readonly number[], value: number): number {
  if (sortedRef.length === 0) return Number.NaN
  const lo = lowerBound(sortedRef, value)
  const hi = upperBound(sortedRef, value)
  return ((lo + hi) / 2 / sortedRef.length) * 100
}

/** Average ranks, 1-based, ties averaged (scipy `rankdata(method="average")`). */
function averageRanks(values: readonly number[]): number[] {
  const order = values.map((value, index) => ({ value, index })).sort((a, b) => a.value - b.value)
  const ranks = new Array<number>(values.length)
  let i = 0
  while (i < order.length) {
    let j = i
    while (j + 1 < order.length && order[j + 1].value === order[i].value) j++
    const rank = (i + j) / 2 + 1
    for (let k = i; k <= j; k++) ranks[order[k].index] = rank
    i = j + 1
  }
  return ranks
}

/** Spearman's ρ with average ranks for ties; NaN when either side is constant. */
export function spearman(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length < 2) return Number.NaN
  const ra = averageRanks(a)
  const rb = averageRanks(b)
  const n = ra.length
  const ma = ra.reduce((s, x) => s + x, 0) / n
  const mb = rb.reduce((s, x) => s + x, 0) / n
  let cov = 0
  let va = 0
  let vb = 0
  for (let i = 0; i < n; i++) {
    cov += (ra[i] - ma) * (rb[i] - mb)
    va += (ra[i] - ma) ** 2
    vb += (rb[i] - mb) ** 2
  }
  if (va === 0 || vb === 0) return Number.NaN
  return cov / Math.sqrt(va * vb)
}

/** Spearman–Brown to full length, negative ρ clipped to 0 (`f2_eval.py` `sb`). */
export function spearmanBrown(rho: number): number {
  if (!Number.isFinite(rho)) return 0
  const r = Math.max(0, rho)
  return (2 * r) / (1 + r)
}

/**
 * Split-half reliability of the within-Fraktion initiatives rate, per Fraktion:
 * Spearman between odd- and even-calendar-month rates of the members with time
 * in both halves, Spearman–Brown corrected. Three members or fewer give 0.
 */
export function initiativeReliability(
  members: ReadonlyArray<{ fraktion: string; inputs: AreaInputs }>,
): Map<string, number> {
  const halves = new Map<string, { odd: number[]; even: number[] }>()
  for (const { fraktion, inputs } of members) {
    let entry = halves.get(fraktion)
    if (!entry) {
      entry = { odd: [], even: [] }
      halves.set(fraktion, entry)
    }
    if (inputs.monthsOdd > 0 && inputs.monthsEven > 0) {
      entry.odd.push(inputs.initOdd / inputs.monthsOdd)
      entry.even.push(inputs.initEven / inputs.monthsEven)
    }
  }
  const out = new Map<string, number>()
  for (const [fraktion, { odd, even }] of halves) {
    out.set(fraktion, odd.length > 3 ? spearmanBrown(spearman(odd, even)) : 0)
  }
  return out
}

// --- phase 2: finalise ------------------------------------------------------

/** Why an MP is outside the reference set, if they hold an office. */
export type OfficeMark = "government" | "praesidium" | null

/** One MP as phase 2 sees them. */
export type ScoringMember = {
  id: string
  /** Grouping key for the within-Fraktion comparisons. */
  fraktion: string
  inputs: AreaInputs
  /** Member of the reference distribution every percentile is taken against. */
  inReference: boolean
  /** Shown as a badge; keeps the member off the least-active board. */
  office: OfficeMark
  /** Counts towards the exact rank: compared (sitting, in a running period)
   * and at or above the exposure floor the reference uses. */
  ranked: boolean
}

/** One area as scored for one MP — the pluggable unit. A role-specific area
 * set (ENG-370's "Regierungsarbeit") is a different list of these. */
export type AreaScore = {
  area: string
  weight: number
  /** 0…100. For initiatives this is the shrunk value init*. */
  percentile: number
  /** The raw per-month value the percentile was taken of. */
  raw: number
}

export type InitiativeDetail = {
  /** Within-Fraktion percentile of the MP's own records. */
  measured: number
  /** r_f — the share of init* that comes from the MP's own records. */
  reliability: number
  /** r_f below `ESTIMATED_BELOW`: labelled "geschätzt". */
  estimated: boolean
}

export type MemberScore = {
  id: string
  areas: AreaScore[]
  initiatives: InitiativeDetail | null
  /** Unrounded weighted mean, for parity tests. */
  score: number
  /** Rounded to 2 places — what the index sorts on. */
  totalScore: number
  /** Competition rank among `ranked` members (ties share), or null. */
  rank: number | null
}

/** Period-level parameters: frozen at the default weights and stored. */
export type ScoreParameters = {
  /** r_f per Fraktion key. */
  reliability: Record<string, number>
  /** The pooled within-Fraktion slope of init on m. */
  slope: number
  chamberRapporteurMean: number
  fraktionRapporteurMean: Record<string, number>
  referenceSize: number
}

type Raw = { speaking: number; committee: number; initiatives: number; voting: number | null }

function rawFor(
  inputs: AreaInputs,
  fraktion: string,
  fmean: ReadonlyMap<string, number>,
  cmean: number,
  chairCredit: number,
): Raw {
  const months = inputs.months
  const perMonth = (count: number) => (months > 0 ? count / months : 0)
  const scale = fmean.get(fraktion) ?? cmean
  let committee = perMonth(inputs.rapporteurships)
  committee = scale > 0 ? (committee / scale) * cmean : committee
  if (inputs.chair) committee += chairCredit
  return {
    speaking: perMonth(inputs.speakWords),
    committee,
    initiatives: perMonth(inputs.initCredit),
    // No named ballot in the window is "not applicable", not 0 % — a month
    // without a roll call says nothing about anyone's attendance.
    voting: inputs.votesEligible > 0 ? inputs.votesCast / inputs.votesEligible : null,
  }
}

function weightedMean(entries: ReadonlyArray<{ weight: number; value: number | null }>): number {
  let sum = 0
  let weight = 0
  for (const entry of entries) {
    if (entry.value === null || !Number.isFinite(entry.value)) continue
    sum += entry.weight * entry.value
    weight += entry.weight
  }
  return weight > 0 ? sum / weight : 50
}

/** The other-three-areas mean m that predicts initiatives (`m_of`). */
function otherAreasMean(
  pct: { speaking: number; committee: number; voting: number | null },
  weights: AreaWeights,
): number {
  return weightedMean([
    { weight: weights.speaking, value: pct.speaking },
    { weight: weights.committee, value: pct.committee },
    { weight: weights.voting, value: pct.voting },
  ])
}

export type FinaliseOptions = {
  weights?: AreaWeights
  chairCredit?: number
  /** A period's frozen r_f and b, for its month rows. Absent: estimate them. */
  frozen?: Pick<ScoreParameters, "reliability" | "slope">
}

/**
 * Phase 2 for one (period, window): percentiles, shrinkage, total, rank.
 *
 * Every member is scored *against* the reference set — office holders and
 * departed members included — so including them shifts nobody else.
 * Speaking, committee work and voting are chamber percentiles; initiatives are
 * a percentile within the MP's own Fraktion's reference, then shrunk towards a
 * prediction from the other three by the Fraktion's reliability r_f:
 *
 *   init* = r_f · init + (1 − r_f) · (50 + b · (m − m̄_f))
 *
 * (Kelley's true-score formula with a covariate; `f2_eval.py` `kelley_parts`).
 * There is no threshold and no coalition list: a Fraktion whose members file
 * no initiatives of their own gets a low r_f from its own data.
 *
 * An area with no reference to compare against — initiatives for an MP whose
 * Fraktion has no reference members (fraktionslos, a Gruppe), voting in a
 * window without a named ballot — is left out and its weight redistributed.
 */
export function finaliseAreaScores(
  members: readonly ScoringMember[],
  options: FinaliseOptions = {},
): { scores: MemberScore[]; parameters: ScoreParameters } {
  const weights = options.weights ?? DEFAULT_AREA_WEIGHTS
  const chairCredit = options.chairCredit ?? CHAIR_CREDIT
  const reference = members.filter((m) => m.inReference && m.inputs.months > 0)
  if (reference.length === 0) {
    // Nobody to compare with — a window before anyone qualified. No member
    // gets a percentile; a NaN total would corrupt the rankings index.
    return {
      scores: members.map((m) => ({
        id: m.id,
        areas: [],
        initiatives: null,
        score: 0,
        totalScore: 0,
        rank: null,
      })),
      parameters: {
        reliability: { ...(options.frozen?.reliability ?? {}) },
        slope: options.frozen?.slope ?? 0,
        chamberRapporteurMean: 0,
        fraktionRapporteurMean: {},
        referenceSize: 0,
      },
    }
  }

  // Rapporteur opportunity: each Fraktion names one rapporteur per item, so a
  // small Fraktion's members carry more each (§3.2b). Means over the reference.
  const byFraktion = new Map<string, number[]>()
  const allRates: number[] = []
  for (const m of reference) {
    const rate = m.inputs.rapporteurships / m.inputs.months
    allRates.push(rate)
    const list = byFraktion.get(m.fraktion) ?? []
    list.push(rate)
    byFraktion.set(m.fraktion, list)
  }
  const mean = (xs: readonly number[]) => xs.reduce((s, x) => s + x, 0) / xs.length
  const cmean = allRates.length > 0 ? mean(allRates) : 0
  const fmean = new Map<string, number>()
  for (const [fraktion, rates] of byFraktion) {
    const sum = rates.reduce((s, x) => s + x, 0)
    fmean.set(
      fraktion,
      rates.length >= MIN_FRAKTION_REFERENCE && sum > 0 ? sum / rates.length : cmean,
    )
  }

  const raw = new Map<string, Raw>()
  for (const m of members) raw.set(m.id, rawFor(m.inputs, m.fraktion, fmean, cmean, chairCredit))

  const refRaw = reference.map((m) => raw.get(m.id) as Raw)
  const sortedSpeak = sortedAscending(refRaw.map((r) => r.speaking))
  const sortedCommittee = sortedAscending(refRaw.map((r) => r.committee))
  const sortedVote = sortedAscending(refRaw.flatMap((r) => (r.voting === null ? [] : [r.voting])))
  const initByFraktion = new Map<string, number[]>()
  for (const m of reference) {
    const list = initByFraktion.get(m.fraktion) ?? []
    list.push((raw.get(m.id) as Raw).initiatives)
    initByFraktion.set(m.fraktion, list)
  }
  const sortedInit = new Map<string, number[]>()
  for (const [fraktion, values] of initByFraktion) sortedInit.set(fraktion, sortedAscending(values))

  type Pct = { speaking: number; committee: number; voting: number | null; init: number | null }
  const pct = new Map<string, Pct>()
  for (const m of members) {
    const r = raw.get(m.id) as Raw
    const initRef = sortedInit.get(m.fraktion)
    pct.set(m.id, {
      speaking: pctAgainst(sortedSpeak, r.speaking),
      committee: pctAgainst(sortedCommittee, r.committee),
      voting:
        r.voting === null || sortedVote.length === 0 ? null : pctAgainst(sortedVote, r.voting),
      init: initRef && initRef.length > 0 ? pctAgainst(initRef, r.initiatives) : null,
    })
  }

  const reliability = options.frozen
    ? new Map(Object.entries(options.frozen.reliability))
    : initiativeReliability(reference)

  const shrink = shrinkInitiatives(
    members.map((m) => {
      const p = pct.get(m.id) as Pct
      return {
        id: m.id,
        fraktion: m.fraktion,
        inReference: m.inReference && m.inputs.months > 0,
        m: otherAreasMean(p, weights),
        init: p.init,
      }
    }),
    reliability,
    options.frozen?.slope,
  )
  const slope = shrink.slope

  const scores: MemberScore[] = members.map((m) => {
    const p = pct.get(m.id) as Pct
    const r = raw.get(m.id) as Raw
    let initiatives: InitiativeDetail | null = null
    const initValue = shrink.values.get(m.id) ?? null
    if (p.init !== null && initValue !== null) {
      const rf = reliability.get(m.fraktion) ?? 0
      initiatives = { measured: p.init, reliability: rf, estimated: rf < ESTIMATED_BELOW }
    }
    const areas: AreaScore[] = [
      { area: "speaking", weight: weights.speaking, percentile: p.speaking, raw: r.speaking },
      { area: "committee", weight: weights.committee, percentile: p.committee, raw: r.committee },
    ]
    if (initValue !== null) {
      areas.push({
        area: "initiatives",
        weight: weights.initiatives,
        percentile: initValue,
        raw: r.initiatives,
      })
    }
    if (p.voting !== null && r.voting !== null) {
      areas.push({ area: "voting", weight: weights.voting, percentile: p.voting, raw: r.voting })
    }
    const score = totalOf(areas)
    return {
      id: m.id,
      areas,
      initiatives,
      score,
      totalScore: Math.round(score * 100) / 100,
      rank: null,
    }
  })

  rankByTotal(scores, new Set(members.filter((m) => m.ranked).map((m) => m.id)))

  const reliabilityOut: Record<string, number> = {}
  for (const [fraktion, value] of reliability) reliabilityOut[fraktion] = value
  const fmeanOut: Record<string, number> = {}
  for (const [fraktion, value] of fmean) fmeanOut[fraktion] = value
  return {
    scores,
    parameters: {
      reliability: reliabilityOut,
      slope,
      chamberRapporteurMean: cmean,
      fraktionRapporteurMean: fmeanOut,
      referenceSize: reference.length,
    },
  }
}

/**
 * The reliability shrinkage of initiatives (ENG-369), on percentiles already
 * computed: for every member with an initiatives percentile,
 *
 *   d     = m − mean_f(m)             (mean over the Fraktion's reference)
 *   b     = Σ r·d·(init − 50) / Σ r·d²  (over the reference; or the frozen b)
 *   init* = r_f · init + (1 − r_f) · (50 + b · d)
 *
 * `f2_eval.py` `kelley_parts` and `v4_lib.py` `init_value("kelley")`.
 */
export function shrinkInitiatives(
  rows: ReadonlyArray<{
    id: string
    fraktion: string
    inReference: boolean
    /** Weighted mean of the other three areas' percentiles. */
    m: number
    /** Within-Fraktion initiatives percentile, or null where none applies. */
    init: number | null
  }>,
  reliability: ReadonlyMap<string, number>,
  frozenSlope?: number,
): { slope: number; values: Map<string, number> } {
  const sums = new Map<string, { sum: number; n: number }>()
  for (const row of rows) {
    if (!row.inReference) continue
    const entry = sums.get(row.fraktion) ?? { sum: 0, n: 0 }
    entry.sum += row.m
    entry.n++
    sums.set(row.fraktion, entry)
  }
  const deviation = (row: { fraktion: string; m: number }): number => {
    const entry = sums.get(row.fraktion)
    return entry && entry.n > 0 ? row.m - entry.sum / entry.n : 0
  }

  let slope = frozenSlope ?? 0
  if (frozenSlope === undefined) {
    let num = 0
    let den = 0
    for (const row of rows) {
      if (!row.inReference || row.init === null) continue
      const r = reliability.get(row.fraktion) ?? 0
      const d = deviation(row)
      num += r * d * (row.init - 50)
      den += r * d * d
    }
    slope = den > 0 ? num / den : 0
  }

  const values = new Map<string, number>()
  for (const row of rows) {
    if (row.init === null) continue
    const r = reliability.get(row.fraktion) ?? 0
    values.set(row.id, r * row.init + (1 - r) * (50 + slope * deviation(row)))
  }
  return { slope, values }
}

/** Weighted mean of the areas present. Weights need not sum to 100. */
export function totalOf(areas: ReadonlyArray<{ weight: number; percentile: number }>): number {
  return weightedMean(areas.map((a) => ({ weight: a.weight, value: a.percentile })))
}

/** Competition ranks by `totalScore` descending, in place — `competitionRanks`
 * in lib/ranking.ts, the one ranking rule on the site. Members outside
 * `ranked` get null. Exported for lib/government-score.ts, which re-ranks
 * after replacing office holders' totals. */
export function rankByTotal(
  scores: Array<{ id: string; totalScore: number; rank: number | null }>,
  ranked: ReadonlySet<string>,
): void {
  for (const score of scores) score.rank = null
  const eligible = scores.filter((s) => ranked.has(s.id))
  eligible.sort((a, b) => b.totalScore - a.totalScore)
  const ranks = competitionRanks(eligible.map((s) => s.totalScore))
  for (const [index, score] of eligible.entries()) score.rank = ranks[index]
}

/**
 * The area that replaces committee work and own initiatives for a member in
 * government office (ENG-370, lib/government-score.ts). Its default weight is
 * theirs combined, so a user's weights carry over: weighting committee work
 * and initiatives up weights a minister's government work up.
 */
export const GOVERNMENT_AREA = "government"

/** The weight `weights` gives an area, the government area included. */
export function areaWeightOf(area: string, weights: AreaWeights): number {
  if (area === GOVERNMENT_AREA) return weights.committee + weights.initiatives
  return (weights as Record<string, number>)[area] ?? 0
}

/**
 * Re-weights stored area percentiles — what the browser does as a slider moves.
 * The stored init* is reused as it is: r_f and b stay frozen at the default
 * weights (§10.2), so custom weights never re-estimate the shrinkage.
 *
 * An area that carries its stored `weight` is scaled by custom ÷ default for
 * its area rather than replaced: an office holder's areas are weighted
 * 30/60/10 (or blended by time in office) rather than 35/60/5, and a backbench
 * member's stored weight *is* the default, so for them this is the custom
 * weight itself. Either way the default weights reproduce `totalScore`.
 */
export function reweight(
  areas: ReadonlyArray<{ area: string; percentile: number; weight?: number }>,
  weights: AreaWeights,
): number {
  const entries = areas.map((a) => {
    const custom = areaWeightOf(a.area, weights)
    const base = areaWeightOf(a.area, DEFAULT_AREA_WEIGHTS)
    return {
      weight: a.weight === undefined || base <= 0 ? custom : a.weight * (custom / base),
      percentile: a.percentile,
    }
  })
  return Math.round(totalOf(entries) * 100) / 100
}
