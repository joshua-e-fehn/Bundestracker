import { bucketFor, initiativeCredit, isRapporteurship } from "./scoring"
import type { EventType } from "./taxonomy"

/**
 * The `referenceType` of a feed event derived from a **Bundesrat** activity
 * (ENG-366) — a Bundestag member, almost always a government office holder,
 * speaking in the other chamber.
 *
 * Its own reference type rather than `dipAktivitaet`, and filed under the
 * `activity` catch-all rather than `speech`, so nothing reading the feed by
 * kind — the "speeches" filter, the per-event score below — mistakes it for
 * Bundestag speaking. The pipeline mints it (`BUNDESRAT_REFERENCE` in
 * pipeline/transform.py), and prefixes the title with `Bundesrat: ` so every
 * surface showing it names the chamber; `scoreEvent` declines to score it.
 */
export const BUNDESRAT_REFERENCE = "dipAktivitaetBR"

/**
 * What one feed entry counts towards its member's activity score.
 *
 * ## Credit, not points
 *
 * Since ENG-368 the score is a weighted mean of four area *percentiles*, each
 * taken against the whole chamber. A percentile is not a sum, so no single
 * entry carries a share of the score — but an entry does carry a fixed
 * **credit in its area's raw count**, and that is what this module derives:
 *
 *  - a co-signed document (Anfrage, Antrag, Entschließungs-/Änderungsantrag,
 *    Gesetzentwurf) credits each signatory 1/N towards **Eigene Initiativen**;
 *  - an own question (`Frage`) credits its author 1 towards initiatives;
 *  - a rapporteurship (`Berichterstattung`) credits 1 towards
 *    **Ausschussarbeit**.
 *
 * The rules are lib/scoring.ts' `initiativeCredit` and `isRapporteurship` —
 * the functions phase 1 of the score runs — applied to the event's title,
 * because the pipeline sets a DIP activity event's `title` to exactly its
 * `aktivitaetsart` (`activity_event_payloads`, pipeline/transform.py).
 *
 * ⚠ The feed has no signer count, so N is the number of members named on the
 * grouped row (lib/feed-grouping.ts), which is the document's signatories as
 * far as the feed has loaded them. The stored score uses the full count.
 *
 * ## The kinds that carry no per-entry credit
 *
 *  - **Votes** are a participation rate over the window's named ballots.
 *  - **Speeches** count words; the word count lives in the `speeches` table,
 *    and the feed event's description is prose.
 *  - **Committee seats** are standing facts, not dated records.
 *  - Recognised kinds the score deliberately does not count — a `Zusatzfrage`,
 *    a government `Antwort` — and kinds nobody has classified yet.
 *
 * `null` rather than `0` for all of these, because zero would be a
 * measurement and these are not measurements.
 */

/** An event's credit, or the reason it has none. */
export type EventScore =
  | { kind: "scored"; area: "initiatives" | "committee"; points: number }
  | { kind: "unscorable"; reason: UnscorableReason }

/**
 * Why a kind carries no per-entry credit. Each maps to a caveat string, so the
 * row says which limit applies rather than a generic dash.
 */
export type UnscorableReason =
  /** A rate over ballots, not a per-ballot count. */
  | "rate"
  /** Counted in words; the count is not on the event. */
  | "perWord"
  /** A standing count with no dated records. */
  | "standing"
  /** A recognised kind the score does not count (supplementary question,
   * government answer). */
  | "notCounted"
  /** An activity kind nothing classifies — counted and surfaced rather than
   * dropped, exactly as convex/activities.ts does. */
  | "unrecognised"
  /** Made in the Bundesrat. Not Bundestag work, so not part of this score
   * (ENG-366). */
  | "bundesrat"

/** The minimum an event needs to be scored. Structural rather than importing a
 * component's type, so this module stays free of React and testable on its own. */
export type ScorableEvent = {
  eventType: EventType
  title: string
  /** Read for one value only: a Bundesrat event is never scored. */
  referenceType?: string | null
}

/** Event types whose credit is not per entry, whatever the title says. */
const FIXED_REASON: Partial<Record<EventType, UnscorableReason>> = {
  speech: "perWord",
  vote: "rate",
  committee: "standing",
}

/** Kinds the score recognises and deliberately counts at 0 (report §3.3). */
const NOT_COUNTED: ReadonlySet<string> = new Set([
  "Zusatzfrage",
  "Antwort",
  "Erwiderung",
  "Einleitende Ausführungen und Beantwortung",
  "Zur Geschäftsordnung BT",
])

/**
 * What one member's entry credits, with `signers` the document's N (1 for a
 * lone entry). Pure, and the same rule the score's phase 1 applies.
 */
export function scoreEvent(event: ScorableEvent, signers = 1): EventScore {
  // Checked first: a Bundesrat event's title is `Rede`.
  if (event.referenceType === BUNDESRAT_REFERENCE)
    return { kind: "unscorable", reason: "bundesrat" }
  const fixed = FIXED_REASON[event.eventType]
  if (fixed) return { kind: "unscorable", reason: fixed }

  const kind = event.title.trim()
  if (isRapporteurship({ aktivitaetsart: kind })) {
    return { kind: "scored", area: "committee", points: 1 }
  }
  const credit = initiativeCredit({ aktivitaetsart: kind, signerCount: signers })
  if (credit > 0) return { kind: "scored", area: "initiatives", points: credit }
  if (NOT_COUNTED.has(kind)) return { kind: "unscorable", reason: "notCounted" }
  // A spoken intervention that reached the catch-all: words, not a record.
  if (bucketFor(kind) === "speeches") return { kind: "unscorable", reason: "perWord" }
  return { kind: "unscorable", reason: "unrecognised" }
}

/**
 * A grouped row's contribution: one member's, and the group's.
 *
 * ## Every member of a group scores the same, by construction
 *
 * This is what keeps the type this simple, and it is not a coincidence worth
 * relying on silently. `groupKey` in lib/feed-grouping.ts is
 * `[eventType, date, title, description]`, and `scoreEvent` reads
 * `eventType` and `title` — **both of them inside that key**. Two events cannot
 * be in one group and score differently; if they scored differently they would
 * have different keys and be different rows.
 *
 * So there is no partial coverage to report and no sum to take: a group either
 * scores, in which case all N members contribute `per` each, or it does not, in
 * which case none of them do. That is why `total` is a multiplication rather
 * than a fold, and why the UI can honestly print "40 × 0,03" as the arithmetic
 * behind its figure — a co-signed document totals 1, however many signed it.
 *
 * If the grouping key ever stops containing `title` or `eventType`, this stops
 * being true and the sum has to come back. lib/feed-scoring.test.ts pins the
 * invariant against the real `groupFeedEvents` so that change fails a test
 * rather than quietly reporting a wrong total.
 */
export type GroupScore = {
  /** What one member contributed — the same for every member. */
  per: EventScore
  /**
   * The group's contribution: `per × count`, or null where a member's own
   * contribution is not apportionable.
   *
   * Null rather than 0 for the same reason `EventScore` is a union: a ballot
   * signed by nobody and a ballot whose score is a rate are different facts, and
   * a row showing "0,0 Punkte" for the second one states the first.
   */
  total: number | null
  /** How many members the row names. */
  count: number
}

/**
 * A grouped row's score, from the fields its members share.
 *
 * Takes the shared fields rather than the group, so this stays independent of
 * `FeedGroup`'s shape and testable without building one — and so the caller
 * cannot pass a group whose actors disagree, which the header explains cannot
 * happen anyway.
 */
export function scoreGroup(row: ScorableEvent & { count: number }): GroupScore {
  // A grouped row is one document and its signers, so the row's member count
  // is the N of each member's 1/N credit.
  const per = scoreEvent(row, Math.max(1, row.count))
  return {
    per,
    total:
      per.kind === "scored"
        ? // Rounded to two places: 1/3 × 3 is 0.9999999999999999 in binary
          // floating point, and a total that disagrees with the arithmetic
          // printed beside it reads as a data error.
          Math.round(per.points * row.count * 100) / 100
        : null,
    count: row.count,
  }
}

/** The figure a row sorts and filters on. Zero for an unscorable row — sorting
 * needs a total order, and "cannot be apportioned" has to land somewhere. The
 * *display* must branch on `total === null` instead, so the two are not
 * conflated where a reader can see them. */
export function sortableScore(score: GroupScore): number {
  return score.total ?? 0
}
