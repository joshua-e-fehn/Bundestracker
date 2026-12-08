import type { TranslationKey } from "@/lib/i18n"

/**
 * Role and outcome sentences for the "Documented contributions and outcomes"
 * profile section (ENG-371).
 *
 * ## Two facts, side by side, never a cause
 *
 * Every line binds a documented role to a documented outcome —
 * "Berichterstattung · Gesetz verkündet" — and that middle dot is the whole
 * claim. A decision does not prove who made it happen (report-impact.md §6),
 * so no wording here says "passed their bill" or "secured", and nothing is
 * coloured as a win or a loss: the outcome is a fact about the dossier, not a
 * grade for the person.
 *
 * ## Which event is "the outcome"
 *
 * The furthest step the record shows, in this order: promulgation, then the
 * latest plenary decision, then a published government answer, then a
 * published committee recommendation, then filing. Not DIP's `beratungsstand`,
 * which is a label it overwrites and which conflates `Verabschiedet` (passed
 * the Bundestag) with `Verkündet` (promulgated) for readers who skim.
 *
 * Pure functions over the query's shape, so the rules are testable without a
 * render — the same split lib/vote-outcomes.ts makes for ballots.
 */

export type DossierRole = "signatory" | "rapporteur"
export type DossierArea = "legislative" | "oversight"
export type DossierOutcome =
  | "adopted"
  | "adoptedAmended"
  | "rejected"
  | "rejectedOnRecommendation"
  | "recommendationAdopted"
  | "referred"
export type DossierEventKind = "filed" | "recommendation" | "answer" | "decision" | "promulgation"

export type OutcomeEvent = {
  kind: DossierEventKind
  date: string
  outcome: DossierOutcome | null
  gazetteReference: string | null
  sourceUrl: string | null
  documentNumber: string | null
}

/** The noun for the dossier, so the sentence says *what* was adopted. */
type Noun = "bill" | "motion" | "inquiry" | "majorInquiry"

export function nounFor(vorgangstyp: string): Noun {
  if (vorgangstyp === "Gesetzgebung") return "bill"
  if (vorgangstyp === "Kleine Anfrage") return "inquiry"
  if (vorgangstyp === "Große Anfrage") return "majorInquiry"
  return "motion"
}

/**
 * The label for a person's role. A signature on an inquiry is named for the
 * instrument ("Kleine Anfrage"), because "co-signatory" undersells the one
 * kind of paper an individual MP can file in their own right.
 */
export function roleKey(role: DossierRole, vorgangstyp: string): TranslationKey {
  if (role === "rapporteur") return "documented.role.rapporteur"
  const noun = nounFor(vorgangstyp)
  if (noun === "inquiry") return "documented.role.inquiry"
  if (noun === "majorInquiry") return "documented.role.majorInquiry"
  return "documented.role.signatory"
}

const DECISION_KEYS: Record<Noun, Record<DossierOutcome, TranslationKey>> = {
  bill: {
    adopted: "documented.outcome.bill.adopted",
    adoptedAmended: "documented.outcome.bill.adoptedAmended",
    rejected: "documented.outcome.bill.rejected",
    rejectedOnRecommendation: "documented.outcome.bill.rejectedOnRecommendation",
    recommendationAdopted: "documented.outcome.recommendationAdopted",
    referred: "documented.outcome.referred",
  },
  motion: {
    adopted: "documented.outcome.motion.adopted",
    adoptedAmended: "documented.outcome.motion.adoptedAmended",
    rejected: "documented.outcome.motion.rejected",
    rejectedOnRecommendation: "documented.outcome.motion.rejectedOnRecommendation",
    recommendationAdopted: "documented.outcome.recommendationAdopted",
    referred: "documented.outcome.referred",
  },
  // Inquiries are not voted on; a decision row on one is a procedural referral.
  inquiry: {
    adopted: "documented.outcome.decided",
    adoptedAmended: "documented.outcome.decided",
    rejected: "documented.outcome.decided",
    rejectedOnRecommendation: "documented.outcome.decided",
    recommendationAdopted: "documented.outcome.recommendationAdopted",
    referred: "documented.outcome.referred",
  },
  majorInquiry: {
    adopted: "documented.outcome.decided",
    adoptedAmended: "documented.outcome.decided",
    rejected: "documented.outcome.decided",
    rejectedOnRecommendation: "documented.outcome.decided",
    recommendationAdopted: "documented.outcome.recommendationAdopted",
    referred: "documented.outcome.referred",
  },
}

/** What the record shows about the dossier, as one sentence and its evidence. */
export type OutcomeLine = {
  key: TranslationKey
  /** Interpolated into the sentence — the gazette reference, today. */
  values?: Record<string, string>
  /** The event the sentence rests on, for its date and link; null when the
   * dossier itself has not been fetched and nothing can be said about it. */
  event: OutcomeEvent | null
}

function latest(events: OutcomeEvent[], test: (event: OutcomeEvent) => boolean) {
  let found: OutcomeEvent | null = null
  for (const event of events) if (test(event) && (!found || event.date >= found.date)) found = event
  return found
}

/**
 * The outcome sentence for one dossier.
 *
 * A referral is the step *before* an outcome, so a later recommendation or
 * answer outranks it; a plenary decision that disposes of the dossier outranks
 * both.
 */
export function outcomeLine(vorgangstyp: string, events: OutcomeEvent[]): OutcomeLine {
  const noun = nounFor(vorgangstyp)

  const promulgated = latest(events, (e) => e.kind === "promulgation")
  if (promulgated) {
    return promulgated.gazetteReference
      ? {
          key: "documented.outcome.promulgatedIn",
          values: { reference: promulgated.gazetteReference },
          event: promulgated,
        }
      : { key: "documented.outcome.promulgated", event: promulgated }
  }

  const decided = latest(
    events,
    (e) => e.kind === "decision" && e.outcome !== null && e.outcome !== "referred",
  )
  if (decided?.outcome) return { key: DECISION_KEYS[noun][decided.outcome], event: decided }

  const answered = latest(events, (e) => e.kind === "answer")
  if (answered) return { key: "documented.outcome.answered", event: answered }

  const recommended = latest(events, (e) => e.kind === "recommendation")
  if (recommended) return { key: "documented.outcome.recommendationPublished", event: recommended }

  const referred = latest(events, (e) => e.kind === "decision" && e.outcome === "referred")
  if (referred) return { key: "documented.outcome.referred", event: referred }

  const filed = latest(events, (e) => e.kind === "filed")
  if (filed) {
    return {
      key:
        noun === "inquiry" || noun === "majorInquiry"
          ? "documented.outcome.noAnswerYet"
          : "documented.outcome.noDecisionYet",
      event: filed,
    }
  }

  return { key: "documented.outcome.notFetched", event: null }
}

/** The filter chip values, in display order. */
export const DOCUMENTED_AREAS: readonly DossierArea[] = ["legislative", "oversight"]

/**
 * Accumulated pages → one entry per dossier.
 *
 * The query groups an MP's roles by dossier within a page, but the cursor runs
 * over roles, so a dossier whose roles straddle a page boundary arrives twice.
 * Two cards for one dossier would read as two contributions; this folds the
 * later one's roles into the first, which is already in place in the list, and
 * keeps everything else from the first (the dossier and its events are the
 * same rows either way).
 */
export function mergeEntries<T extends { dipVorgangId: string; roles: readonly unknown[] }>(
  entries: readonly T[],
): T[] {
  const merged: T[] = []
  const at = new Map<string, number>()
  for (const entry of entries) {
    const index = at.get(entry.dipVorgangId)
    if (index === undefined) {
      at.set(entry.dipVorgangId, merged.length)
      merged.push(entry)
    } else {
      const first = merged[index]
      merged[index] = { ...first, roles: [...first.roles, ...entry.roles] }
    }
  }
  return merged
}
