/**
 * "Regierungsarbeit im Parlament" — the area that replaces committee work and
 * own initiatives for a member who holds federal government office (ENG-370).
 *
 * ## Why a different area set at all
 *
 * A Parlamentarische Staatssekretärin or a minister cannot sit on a standing
 * committee and does not file opposition-style initiatives. Scored on the
 * backbench areas, the 51 WP21 office holders average 23.7 and 36 of them sit
 * in the bottom quintile (report-government.md §4.4, model `M0`). Their
 * measurable parliamentary job is different: answering MPs' questions, facing
 * the Regierungsbefragung, giving Regierungserklärungen, speaking for the
 * government in the Bundesrat.
 *
 * ## The model (report §4.3, `F_role_raw`, scripts 10–12)
 *
 * Three tiers, each scored against its own peers ("role peers"):
 *
 *  - **cabinet** (Bundeskanzler, Bundesminister): Speaking 30 · A 30 · B 30 ·
 *    Voting 10. Speaking and A are both the cabinet-peer percentile of
 *    delivered words per month in office — defending the government's policy
 *    at the lectern *is* a minister's main measurable parliamentary job. B is
 *    the cabinet-peer percentile of
 *    (3 × Regierungsbefragungen + 2 × Regierungserklärungen + 1 × Bundesrat
 *    speeches + 0.1 × answers) per month in office.
 *  - **answering** (Parlamentarische Staatssekretäre, and the Staatsminister of
 *    the Auswärtiges Amt and the Bundeskanzleramt, who sign their house's
 *    answers): Speaking 30 · A 40 · B 20 · Voting 10. A is 50 % the
 *    within-ministry relative answer rate (answers per month ÷ the mean of the
 *    ministry's answering office holders) and 50 % the cross-ministry answer
 *    rate, each as a percentile; B is Bundesrat speeches per month.
 *  - **delegate** (every other Staatsminister — the Beauftragte, who carry no
 *    Ressort signing authority): Speaking 30 · A 30 · B 30 · Voting 10, where
 *    A is a neutral 50 and B is half role-peer speaking, half Bundesrat. The
 *    UI labels them "eingeschränkte Datenlage".
 *
 * Speaking is the role-peer percentile (cabinet against cabinet, everyone else
 * against the non-cabinet office holders); voting is the chamber percentile
 * against the backbench reference, statutory leave excused. `F_role_raw` over
 * `F_ch_raw` because it centres both tiers on the backbench mean (PStS 51.4,
 * Kabinett 47.4 against 50.0) without the delegation adjustment the report
 * itself calls optional (`F_role_del` moves only the five BMWE/AA members).
 *
 * ## What is never counted
 *
 * Ministry-level output — government bills, Verordnungen, answers to Kleine
 * Anfragen — is signed by the ministry, not by a person, and its volume is set
 * by the portfolio (BMJV 48 bills, BMZ 4; BMI 583 Kleine Anfragen, BMWSB 58).
 * Crediting it to the political leadership raises the PStS score's correlation
 * with ministry size to r = +0.67 (§3.3). Only person-signed records count.
 *
 * ## Office changes mid-window
 *
 * A member in office for part of a window gets a tenure-weighted blend:
 * share × government score + (1 − share) × the backbench score of the days out
 * of office (report §4.3, rule `G5`). The tier and ministry are those of the
 * office held longest in the window.
 */

import {
  type AreaInputs,
  type AreaScore,
  daysInOffice,
  type FinaliseOptions,
  finaliseAreaScores,
  GOVERNMENT_AREA,
  type MemberScore,
  MONTH_DAYS,
  pctAgainst,
  rankByTotal,
  type ScoreParameters,
  type ScoringMember,
  sortedAscending,
  totalOf,
} from "./scoring"

// --- offices ----------------------------------------------------------------

/** The `governmentOffices.kind` values that are executive office. The
 * Präsidium keeps the backbench areas: its members still sit on committees
 * and file initiatives, they only lose plenary speaking time. */
export const EXECUTIVE_KINDS: ReadonlySet<string> = new Set([
  "bundeskanzler",
  "bundesminister",
  "parlamentarischer_staatssekretaer",
  "staatsminister",
])

export type GovernmentTier = "cabinet" | "answering" | "delegate"

/** Houses whose Staatsminister sign that house's answers to MPs, as a PStS
 * does in a line ministry (report §1.3, §4.3 Tier 3). Every other Staatsminister
 * is a Beauftragte without Ressort signing authority — WP21: Pawlik (BMAS),
 * Kaiser (BMF). */
export const ANSWERING_HOUSES: ReadonlySet<string> = new Set([
  "Auswärtiges Amt",
  "Bundeskanzleramt",
])

export function tierFor(kind: string, ministry: string | null): GovernmentTier {
  if (kind === "bundeskanzler" || kind === "bundesminister") return "cabinet"
  if (kind === "staatsminister" && !ANSWERING_HOUSES.has((ministry ?? "").trim())) {
    return "delegate"
  }
  return "answering"
}

/** One stored office, as `governmentOffices` holds it. `endDate` is exclusive,
 * as `officeDuring` in convex/activityScores.ts reads it: a successor appointed
 * on the day of a dismissal holds the office from that day. */
export type OfficeRecord = {
  kind: string
  title: string
  ministry: string | null
  startDate: string
  endDate: string | null
}

/** A mandate or office span; `end` exclusive, null while it runs. */
export type Span = { start: string; end: string | null }

/** The member's executive office spans, clipped to the mandate and merged, so
 * a portfolio swap on one day (Warken BMG → BKAmt) is one unbroken span. */
export function executiveSpans(
  offices: ReadonlyArray<OfficeRecord>,
  mandate: Span | null | undefined,
): Span[] {
  if (!mandate) return []
  const clipped: Span[] = []
  for (const office of offices) {
    if (!EXECUTIVE_KINDS.has(office.kind)) continue
    const start = office.startDate > mandate.start ? office.startDate : mandate.start
    const end =
      office.endDate === null
        ? mandate.end
        : mandate.end === null || office.endDate < mandate.end
          ? office.endDate
          : mandate.end
    if (end !== null && end <= start) continue
    clipped.push({ start, end })
  }
  clipped.sort((a, b) => a.start.localeCompare(b.start))
  const merged: Span[] = []
  for (const span of clipped) {
    const last = merged.at(-1)
    if (last && (last.end === null || span.start <= last.end)) {
      if (last.end !== null && (span.end === null || span.end > last.end)) last.end = span.end
      continue
    }
    merged.push({ ...span })
  }
  return merged
}

/** The day the period's government took office: its earliest executive
 * appointment, or null in a period with none on record (WP19/WP20 carry no
 * `Ministerium` entries — report §6.5). */
export function governmentFormation(offices: ReadonlyArray<OfficeRecord>): string | null {
  let first: string | null = null
  for (const office of offices) {
    if (!EXECUTIVE_KINDS.has(office.kind)) continue
    if (first === null || office.startDate < first) first = office.startDate
  }
  return first
}

/** Whether an ISO date lies in one of the spans (end exclusive, open to `asOf`). */
export function inSpans(spans: ReadonlyArray<Span>, date: string, asOf: string): boolean {
  const day = date.slice(0, 10)
  for (const span of spans) {
    if (day < span.start) continue
    if (span.end === null ? day <= asOf : day < span.end) return true
  }
  return false
}

/** Days of the spans inside `[from, to]`, split odd/even like `daysInOffice`. */
export function daysInSpans(
  spans: ReadonlyArray<Span>,
  from: string,
  to: string,
  asOf: string,
): { days: number; odd: number; even: number } {
  const total = { days: 0, odd: 0, even: 0 }
  for (const span of spans) {
    const part = daysInOffice(span, from, to, asOf)
    total.days += part.days
    total.odd += part.odd
    total.even += part.even
  }
  return total
}

/** The executive office held for the most days of `[from, to]` (the later one
 * on a tie), which decides the tier and the ministry pool. Null if none. */
export function dominantOffice(
  offices: ReadonlyArray<OfficeRecord>,
  mandate: Span | null | undefined,
  from: string,
  to: string,
  asOf: string,
): OfficeRecord | null {
  let best: OfficeRecord | null = null
  let bestDays = 0
  for (const office of offices) {
    if (!EXECUTIVE_KINDS.has(office.kind)) continue
    const spans = executiveSpans([office], mandate)
    const { days } = daysInSpans(spans, from, to, asOf)
    if (days <= 0) continue
    if (days > bestDays || (days === bestDays && best && office.startDate > best.startDate)) {
      best = office
      bestDays = days
    }
  }
  return best
}

// --- what counts --------------------------------------------------------------

/** A person-signed record of government work in parliament. */
export type GovernmentActivity = "answer" | "befragung" | "declaration" | "bundesrat"

/** DIP's activity kind for one answer to an MP's written or oral question,
 * signed by the answering PStS or Staatsminister (report §1.1). */
export const ANSWER_KIND = "Antwort"

/** DIP's activity kind for the minister or Chancellor who opens and answers a
 * Befragung der Bundesregierung — one record per appearance (§1.1, §2.3). */
export const BEFRAGUNG_KIND = "Einleitende Ausführungen und Beantwortung"

/**
 * Whether a DIP `Rede` belongs to a Regierungserklärung debate, from the
 * referenced procedure's title (`activities.description`). DIP files the
 * declaration and every reply under the same Vorgang (§2.3); an office holder
 * speaking in it is, in practice, the declarant — the WP21 check reproduces
 * the report's per-person counts exactly (Merz 9, every other minister 1).
 * The first-government-speaker rule the report applies needs speaker order,
 * which the activity stream does not carry.
 *
 * "Regierungsprogramm" is the Vorgang DIP files the 2025 inaugural
 * declarations under (14–16 May 2025, one per minister).
 */
export function isGovernmentDeclaration(description: string | null | undefined): boolean {
  if (!description) return false
  const folded = description.toLowerCase().trim()
  return folded.includes("regierungserklärung") || folded === "regierungsprogramm"
}

/**
 * The government-work class of one DIP activity, or null.
 *
 * Read for every activity, but only counted for dates in executive office
 * (`narrowGovernment`): that filter is what drops the outgoing Ampel cabinet's
 * caretaker answers from WP21 (report §1.3) and a minister's Rede from before
 * their appointment.
 */
export function governmentActivity(row: {
  aktivitaetsart: string
  chamber?: "BT" | "BR" | null
  description?: string | null
}): GovernmentActivity | null {
  if (row.chamber === "BR") {
    // Rede and Rede (zu Protokoll gegeben) — the government's statement in the
    // Bundesrat, delivered or filed. Not Berichterstattung or a §32 statement.
    return row.aktivitaetsart.toLowerCase().includes("rede") ? "bundesrat" : null
  }
  if (row.aktivitaetsart === ANSWER_KIND) return "answer"
  if (row.aktivitaetsart === BEFRAGUNG_KIND) return "befragung"
  if (row.aktivitaetsart === "Rede" && isGovernmentDeclaration(row.description)) {
    return "declaration"
  }
  return null
}

/** Excused ballots more than this many days apart are separate leaves. */
export const LEAVE_GAP_DAYS = 45

/**
 * Statutory leave as spans, from the dates of the ballots excused for it
 * (`isStatutoryLeave`): consecutive excused ballots closer than
 * `LEAVE_GAP_DAYS` form one span, first to last excused ballot inclusive.
 *
 * A lower bound by construction — ballots fall on sitting days only — and the
 * only dated record of the leave there is. WP21: Hubertz 98 days, Pawlik 93,
 * Kaiser 16 (the report deducted a hand-set 3.0 / 3.0 / 1.5 months).
 */
export function leaveSpans(excusedDates: ReadonlyArray<string>): Span[] {
  const sorted = [...excusedDates].map((d) => d.slice(0, 10)).sort()
  const spans: Span[] = []
  const dayMs = 86_400_000
  const next = (iso: string) =>
    new Date(Date.parse(`${iso}T00:00:00Z`) + dayMs).toISOString().slice(0, 10)
  for (const date of sorted) {
    const last = spans.at(-1)
    if (last?.end) {
      const lastDay = Date.parse(`${last.end}T00:00:00Z`) - dayMs
      if ((Date.parse(`${date}T00:00:00Z`) - lastDay) / dayMs <= LEAVE_GAP_DAYS) {
        last.end = next(date)
        continue
      }
    }
    spans.push({ start: date, end: next(date) })
  }
  return spans
}

/** Intersection of two span lists (both end-exclusive; null = open). */
export function intersectSpans(a: ReadonlyArray<Span>, b: ReadonlyArray<Span>): Span[] {
  const out: Span[] = []
  for (const x of a) {
    for (const y of b) {
      const start = x.start > y.start ? x.start : y.start
      const end = x.end === null ? y.end : y.end === null ? x.end : x.end < y.end ? x.end : y.end
      if (end !== null && end <= start) continue
      out.push({ start, end })
    }
  }
  return out
}

// --- phase 1 inputs -------------------------------------------------------------

/** The backbench inputs without the government block, for the days out of office. */
export type BenchInputs = Omit<AreaInputs, "government">

/**
 * One member's government-office inputs for one window — stored on the score
 * row as `areaInputs.government`, present only when they held executive
 * office in it.
 */
export type GovernmentInputs = {
  /** Exposure in office, in the window's month unit, before leave. */
  officeMonths: number
  /** Statutory leave inside the office spans, same unit. */
  leaveMonths: number
  /** Delivered words on days in office. */
  speakWords: number
  /** DIP `Antwort` records signed in office. */
  answers: number
  /** Distinct sitting days answering a Befragung der Bundesregierung. */
  befragungen: number
  /** Regierungserklärungen given. */
  declarations: number
  /** Speeches for the government in the Bundesrat. */
  bundesrat: number
  /** Named ballots in office, statutory leave removed from both. */
  votesCast: number
  votesEligible: number
  /** The backbench inputs of the window's days out of office, for the blend;
   * null when the office covered the whole window. */
  backbench: BenchInputs | null
}

/** The month unit of a window: 30.4375 days for the period, the month's
 * elapsed days for a month row (`narrow` in convex/activityScores.ts). */
export function monthsFor(days: number, month: string | null, elapsed: number): number {
  if (month === null) return days / MONTH_DAYS
  return elapsed > 0 ? days / elapsed : 0
}

// --- phase 2 -----------------------------------------------------------------------

/** Area weights inside each tier (sub-areas A and B together are the
 * "Regierungsarbeit im Parlament" area). */
export const GOVERNMENT_WEIGHTS: Record<
  GovernmentTier,
  { speaking: number; partA: number; partB: number; voting: number }
> = {
  cabinet: { speaking: 30, partA: 30, partB: 30, voting: 10 },
  answering: { speaking: 30, partA: 40, partB: 20, voting: 10 },
  delegate: { speaking: 30, partA: 30, partB: 30, voting: 10 },
}

/** The cabinet accountability index (report §4.3 Tier 2): Befragung
 * appearances weigh most because they are the scheduled, unscripted
 * accountability format; answers weigh little because ministers delegate them
 * to their PStS by design. */
export const ACCOUNTABILITY_WEIGHTS = { befragung: 3, declaration: 2, bundesrat: 1, answer: 0.1 }

/** The neutral value of an area that cannot be measured for a role. */
export const NEUTRAL_PERCENTILE = 50

/** What phase 2 needs about a government member beyond `ScoringMember`. */
export type GovernmentMember = {
  office: OfficeRecord
  inputs: GovernmentInputs
}

/** One sub-area of the government area, stored for display. */
export type GovernmentPart = { part: "A" | "B"; weight: number; percentile: number; raw: number }

/** The government detail stored on `areaScores.government`. */
export type GovernmentDetail = {
  tier: GovernmentTier
  kind: string
  title: string
  ministry: string | null
  /** Share of the window in office, 0…1 — the blend weight. */
  share: number
  /** "eingeschränkte Datenlage": the delegate tier's answers are not measurable. */
  limitedData: boolean
  /** The government score before blending, 0…100. */
  score: number
  /** The backbench score of the days out of office, or null. */
  backbenchScore: number | null
  parts: GovernmentPart[]
}

export type FinalisedMember = MemberScore & {
  government: GovernmentDetail | null
  /** Every day in office in the window was statutory leave and there is no
   * backbench stretch to score instead: no areas, no rank, not a zero. */
  excused: boolean
}

/** Months in office net of statutory leave — the denominator of every
 * government rate, and the exposure the floor is judged on. */
function netOfficeMonths(inputs: GovernmentInputs): number {
  return Math.max(0, inputs.officeMonths - inputs.leaveMonths)
}

/**
 * The exposure a member's exact rank is judged on against the floor
 * (`belowExposureFloor` in convex/activityScores.ts). For an office holder
 * scored on the government area it is the time actually measured: months in
 * office net of statutory leave plus the backbench stretch. The mandate's
 * `months` would rank a member on leave for 25 of 30 days in office on a rate
 * divided by the other five.
 */
export function rankingExposure(
  inputs: Pick<AreaInputs, "months">,
  government: GovernmentInputs | null,
): number {
  if (government === null) return inputs.months
  return netOfficeMonths(government) + (government.backbench?.months ?? 0)
}

type Rates = {
  speak: number
  answers: number
  bundesrat: number
  accountability: number
  voting: number | null
}

function ratesOf(inputs: GovernmentInputs): Rates {
  const months = netOfficeMonths(inputs)
  const per = (n: number) => (months > 0 ? n / months : 0)
  return {
    speak: per(inputs.speakWords),
    answers: per(inputs.answers),
    bundesrat: per(inputs.bundesrat),
    accountability: per(
      ACCOUNTABILITY_WEIGHTS.befragung * inputs.befragungen +
        ACCOUNTABILITY_WEIGHTS.declaration * inputs.declarations +
        ACCOUNTABILITY_WEIGHTS.bundesrat * inputs.bundesrat +
        ACCOUNTABILITY_WEIGHTS.answer * inputs.answers,
    ),
    voting: inputs.votesEligible > 0 ? inputs.votesCast / inputs.votesEligible : null,
  }
}

const BENCH_SUFFIX = "\u0000bench"

/**
 * Phase 2 with government office: the backbench score of every member
 * (`finaliseAreaScores`), then, for each office holder, the government area
 * set against role peers, blended by time in office, then exact ranks over
 * the final totals.
 *
 * `minExposure` is the reference floor of the window (6 months for a period,
 * half a month for a month row): only office holders with at least that long
 * in office form a peer pool, so a minister two weeks into the job is scored
 * against the pool without moving it. A tier with nobody above the floor
 * compares within everyone of the tier.
 *
 * Office holders stay outside the backbench reference (`inReference` false),
 * as before, so this changes nobody else's score.
 */
export function finaliseMemberScores(
  members: ReadonlyArray<ScoringMember & { government?: GovernmentMember | null }>,
  options: FinaliseOptions & { minExposure: number },
): { scores: FinalisedMember[]; parameters: ScoreParameters } {
  // Shadow members carry the out-of-office backbench inputs of a member in
  // office for part of the window. Never in the reference, never ranked.
  const shadows: ScoringMember[] = []
  for (const m of members) {
    const bench = m.government?.inputs.backbench
    if (bench && bench.months > 0) {
      shadows.push({
        id: m.id + BENCH_SUFFIX,
        fraktion: m.fraktion,
        inputs: bench,
        inReference: false,
        office: null,
        ranked: false,
      })
    }
  }
  const base = finaliseAreaScores([...members, ...shadows], options)
  const byId = new Map(base.scores.map((s) => [s.id, s]))

  const reference = members.filter((m) => m.inReference && m.inputs.months > 0)
  const refVotes = sortedAscending(
    reference.flatMap((m) =>
      m.inputs.votesEligible > 0 ? [m.inputs.votesCast / m.inputs.votesEligible] : [],
    ),
  )

  type Gov = {
    id: string
    tier: GovernmentTier
    office: OfficeRecord
    inputs: GovernmentInputs
    rates: Rates
    pooled: boolean
  }
  const gov: Gov[] = []
  for (const m of members) {
    const g = m.government
    if (!g || netOfficeMonths(g.inputs) <= 0) continue
    gov.push({
      id: m.id,
      tier: tierFor(g.office.kind, g.office.ministry),
      office: g.office,
      inputs: g.inputs,
      rates: ratesOf(g.inputs),
      pooled: netOfficeMonths(g.inputs) >= options.minExposure,
    })
  }
  const poolOf = (pred: (g: Gov) => boolean): Gov[] => {
    const all = gov.filter(pred)
    const pooled = all.filter((g) => g.pooled)
    return pooled.length > 0 ? pooled : all
  }
  // The pools of report script 12: answer volume, Bundesrat rate and a PStS's
  // within-ministry ratio are benchmarked against the Parlamentarische
  // Staatssekretäre — the office whose job the answers are; an answering
  // Staatsminister's house ratio against everyone who answers for a house. The
  // delegate tier's Bundesrat rate is compared with the other Staatsminister.
  // Each falls back to the wider pool when it is empty.
  const cabinet = poolOf((g) => g.tier === "cabinet")
  const nonCabinet = poolOf((g) => g.tier !== "cabinet")
  const answering = poolOf((g) => g.tier === "answering")
  const pstsOnly = poolOf((g) => g.office.kind === "parlamentarischer_staatssekretaer")
  const volume = pstsOnly.length > 0 ? pstsOnly : answering
  const ministers = poolOf((g) => g.office.kind === "staatsminister")
  const delegatePeers = ministers.length > 0 ? ministers : nonCabinet

  const ministryKey = (g: Gov) => (g.office.ministry ?? "").trim()
  const ministryMean = new Map<string, number>()
  for (const key of new Set(gov.filter((g) => g.tier === "answering").map(ministryKey))) {
    const inPool = answering.filter((g) => ministryKey(g) === key)
    const peers =
      inPool.length > 0
        ? inPool
        : gov.filter((g) => g.tier === "answering" && ministryKey(g) === key)
    ministryMean.set(key, peers.reduce((s, g) => s + g.rates.answers, 0) / peers.length)
  }
  const relative = (g: Gov) => {
    const mean = ministryMean.get(ministryKey(g)) ?? 0
    return mean > 0 ? g.rates.answers / mean : 1
  }
  const sorted = (pool: Gov[], f: (g: Gov) => number) => sortedAscending(pool.map(f))
  const cabSpeak = sorted(cabinet, (g) => g.rates.speak)
  const cabAcct = sorted(cabinet, (g) => g.rates.accountability)
  const nonCabSpeak = sorted(nonCabinet, (g) => g.rates.speak)
  const delegateBr = sorted(delegatePeers, (g) => g.rates.bundesrat)
  const pstsRel = sorted(volume, relative)
  const ansRel = sorted(answering, relative)
  const ansRate = sorted(volume, (g) => g.rates.answers)
  const ansBr = sorted(volume, (g) => g.rates.bundesrat)

  const govDetail = new Map<string, { areas: AreaScore[]; detail: GovernmentDetail }>()
  for (const g of gov) {
    const w = GOVERNMENT_WEIGHTS[g.tier]
    let speaking: number
    let partA: number
    let partB: number
    let rawA: number
    let rawB: number
    if (g.tier === "cabinet") {
      speaking = pctAgainst(cabSpeak, g.rates.speak)
      partA = speaking
      partB = pctAgainst(cabAcct, g.rates.accountability)
      rawA = g.rates.speak
      rawB = g.rates.accountability
    } else if (g.tier === "answering") {
      speaking = pctAgainst(nonCabSpeak, g.rates.speak)
      const relPool = g.office.kind === "parlamentarischer_staatssekretaer" ? pstsRel : ansRel
      partA = 0.5 * pctAgainst(relPool, relative(g)) + 0.5 * pctAgainst(ansRate, g.rates.answers)
      partB = pctAgainst(ansBr, g.rates.bundesrat)
      rawA = g.rates.answers
      rawB = g.rates.bundesrat
    } else {
      speaking = pctAgainst(nonCabSpeak, g.rates.speak)
      partA = NEUTRAL_PERCENTILE
      partB = 0.5 * speaking + 0.5 * pctAgainst(delegateBr, g.rates.bundesrat)
      rawA = g.rates.answers
      rawB = g.rates.bundesrat
    }
    const governmentPct = (w.partA * partA + w.partB * partB) / (w.partA + w.partB)
    const areas: AreaScore[] = [
      { area: "speaking", weight: w.speaking, percentile: speaking, raw: g.rates.speak },
      {
        area: GOVERNMENT_AREA,
        weight: w.partA + w.partB,
        percentile: governmentPct,
        raw: rawA,
      },
    ]
    if (g.rates.voting !== null && refVotes.length > 0) {
      areas.push({
        area: "voting",
        weight: w.voting,
        percentile: pctAgainst(refVotes, g.rates.voting),
        raw: g.rates.voting,
      })
    }
    govDetail.set(g.id, {
      areas,
      detail: {
        tier: g.tier,
        kind: g.office.kind,
        title: g.office.title,
        ministry: g.office.ministry,
        share: 1,
        limitedData: g.tier === "delegate",
        score: totalOf(areas),
        backbenchScore: null,
        parts: [
          { part: "A", weight: w.partA, percentile: partA, raw: rawA },
          { part: "B", weight: w.partB, percentile: partB, raw: rawB },
        ],
      },
    })
  }

  const scores: FinalisedMember[] = []
  for (const m of members) {
    const own = byId.get(m.id) as MemberScore
    const gi = m.government?.inputs
    if (!gi) {
      scores.push({ ...own, government: null, excused: false })
      continue
    }
    const bench = byId.get(m.id + BENCH_SUFFIX)
    const g = govDetail.get(m.id)
    if (!g) {
      // Every day in office was statutory leave. The days in office are never
      // scored by the backbench formula: the window's backbench stretch is the
      // only measured part, and without one there is nothing to score at all.
      scores.push(
        bench && bench.areas.length > 0
          ? { ...bench, id: m.id, government: null, excused: false }
          : {
              id: m.id,
              areas: [],
              initiatives: null,
              score: 0,
              totalScore: 0,
              rank: null,
              government: null,
              excused: true,
            },
      )
      continue
    }
    const benchMonths = gi.backbench?.months ?? 0
    const share = gi.officeMonths / (gi.officeMonths + benchMonths)
    const blend = bench && bench.areas.length > 0 && share < 1
    const areas = blend ? blendAreas(g.areas, share, bench.areas, 1 - share) : g.areas
    const score = totalOf(areas)
    scores.push({
      id: m.id,
      areas,
      // The backbench initiatives detail applies only to the blended share.
      initiatives: blend ? bench.initiatives : null,
      score,
      totalScore: Math.round(score * 100) / 100,
      rank: null,
      government: {
        ...g.detail,
        share: blend ? share : 1,
        backbenchScore: blend ? bench.score : null,
      },
      excused: false,
    })
  }

  // Only a computed score is ranked, whatever the caller's floor says. A
  // member excused for the whole window has none, and nor does anyone in a
  // window with an empty reference: `finaliseAreaScores` returns empty areas
  // and null ranks there, and ranking those placeholder zeros would hand out
  // exact ranks the data does not support.
  const scored = new Set(scores.filter((s) => s.areas.length > 0).map((s) => s.id))
  rankByTotal(scores, new Set(members.filter((m) => m.ranked && scored.has(m.id)).map((m) => m.id)))
  return { scores, parameters: base.parameters }
}

/**
 * Two area sets as one list whose weighted mean is
 * `share · mean(a) + rest · mean(b)`: each set's weights are scaled to sum to
 * its share of 100, and an area present in both (speaking, voting) becomes one
 * entry whose percentile is the weight-averaged one. `totalOf` and `reweight`
 * read it like any other list.
 */
export function blendAreas(
  a: ReadonlyArray<AreaScore>,
  share: number,
  b: ReadonlyArray<AreaScore>,
  rest: number,
): AreaScore[] {
  const out = new Map<string, AreaScore>()
  for (const [list, part] of [
    [a, share],
    [b, rest],
  ] as const) {
    const sum = list.reduce((s, x) => s + x.weight, 0)
    if (sum <= 0 || part <= 0) continue
    for (const x of list) {
      const weight = (x.weight / sum) * 100 * part
      const prior = out.get(x.area)
      if (!prior) {
        out.set(x.area, { ...x, weight })
        continue
      }
      const total = prior.weight + weight
      out.set(x.area, {
        area: x.area,
        weight: total,
        percentile: (prior.percentile * prior.weight + x.percentile * weight) / total,
        raw: (prior.raw * prior.weight + x.raw * weight) / total,
      })
    }
  }
  return [...out.values()]
}
