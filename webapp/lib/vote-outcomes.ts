import type { TranslationKey } from "@/lib/i18n"

/**
 * Reading a ballot's published outcome — its colour, and its English rendering.
 *
 * `voteSheets.result` is DIP's `beschlusstenor`, which is a **string, not an
 * enum** (§3.2 of docs/api-research.md). There is no catalogue endpoint and no
 * published value list, so nothing here may be total: both functions below are
 * routing rules with a default, in the same spirit as `bucketFor` in
 * lib/scoring.ts and `EVENT_TYPE_PATTERNS` in the pipeline's transform.
 *
 * Extracted from components/vote-outcome-badge.tsx so the rules are testable
 * without rendering — the badge is now the caller, not the definition.
 */

// --- tone -----------------------------------------------------------------

/**
 * How a badge should be coloured.
 *
 * `neutral` is a real answer, not a fallback for failure: the sources carry
 * outcomes that are neither a pass nor a rejection — `Überweisung` (referred to
 * committee), `Erledigt`, `Zurückgezogen` — and forcing one of those into green
 * or red would assert something the chamber did not decide.
 */
export type OutcomeTone = "passed" | "rejected" | "pending" | "unpublished" | "neutral"

/** Today as `YYYY-MM-DD` in UTC — the same calendar the stored ballot dates
 * use (lib/bundestag.ts formats them with `timeZone: "UTC"` for this reason). */
export function todayIso(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10)
}

/**
 * The tone for one published outcome.
 *
 * `pending` is tested **first**, before the substring rules, and that ordering
 * matters: an empty result is the absence of a decision, so it must never pick
 * up a colour. (It could not today — the empty string contains no needle — but
 * the rules below are substring matches over free text, and a later addition
 * that happened to match `""` would silently colour every unpublished ballot.)
 *
 * Matching is loose and on the German, because that is what the field contains
 * in both locales. It is only ever used to pick a colour; the wording shown to
 * the reader goes through `outcomeKey`, which is exact.
 */
export function outcomeTone(
  result: string,
  date?: string,
  today: string = todayIso(),
): OutcomeTone {
  if (result.trim() === "") {
    // ENG-303: "pending" claimed the decision was still to come, on ballots
    // months old whose outcome simply never reached this site. Only a ballot
    // held today can honestly be pending; an older one with no outcome is
    // labelled as exactly that. Dates are ISO, so the comparison is a string
    // one. No date (a caller that does not know it) keeps the old reading.
    return date !== undefined && date < today ? "unpublished" : "pending"
  }

  const folded = result.toLowerCase()
  // Rejection is tested before adoption, and that order is load-bearing: DIP
  // pairs `Ablehnung der Vorlage` with remarks like `Annahme der
  // Beschlussempfehlung auf Ablehnung`, and a tenor naming both must read as
  // the defeat it records.
  if (folded.includes("ablehnung") || folded.includes("abgelehnt")) return "rejected"
  // `Zustimmung` (consent, e.g. to a Bundeswehr mandate) is a live WP21 tenor
  // that contains neither "annahme" nor "angenommen".
  if (folded.includes("annahme") || folded.includes("angenommen") || folded.includes("zustimmung"))
    return "passed"
  return "neutral"
}

// --- translation ----------------------------------------------------------

/**
 * Known tenors → their dictionary key.
 *
 * **Exact match, deliberately, where `outcomeTone` is a substring match.** The
 * two answer different questions and can afford different confidence: a colour
 * is a hint, a label is a claim. `Ablehnung der Vorlage in der Ausschussfassung`
 * shares a prefix with `Ablehnung der Vorlage` and means something narrower, so
 * a substring rule would print a translation that drops the qualifier — and the
 * one thing this file must not do is restate a vote's outcome as something the
 * Bundestag did not say.
 *
 * An unlisted tenor is not an error. `outcomeKey` returns null and the caller
 * prints the German verbatim, which is the honest rendering of an outcome no
 * translation has been agreed for. Adding an entry later is additive and needs
 * no migration: the stored value never changes.
 *
 * Typed `Record<string, TranslationKey>`, so an entry naming a key that is not
 * in the dictionary fails `pixi run typecheck` rather than rendering the key.
 */
const OUTCOME_KEYS: Record<string, TranslationKey> = {
  annahme: "votes.outcome.annahme",
  ablehnung: "votes.outcome.ablehnung",
  "annahme der vorlage": "votes.outcome.annahmeDerVorlage",
  "ablehnung der vorlage": "votes.outcome.ablehnungDerVorlage",
  "ablehnung des änderungsantrags": "votes.outcome.ablehnungDesAenderungsantrags",
  zustimmung: "votes.outcome.zustimmung",
  "annahme in ausschussfassung": "votes.outcome.annahmeInAusschussfassung",
  überweisung: "votes.outcome.ueberweisung",
  erledigt: "votes.outcome.erledigt",
  zurückgezogen: "votes.outcome.zurueckgezogen",
}

/** Every tenor this module can translate, for the round-trip test that keeps the
 * German dictionary values identical to the stored strings. */
export const TRANSLATABLE_OUTCOMES = Object.keys(OUTCOME_KEYS)

/**
 * The dictionary key for one published outcome, or null if there is none.
 *
 * Case and internal whitespace are normalised before the lookup — DIP embeds
 * literal line breaks in free-text fields (the pipeline's `clean_text` collapses
 * them at ingest, and this is the same tolerance applied at the far end), so a
 * re-export that changes one space should not silently stop translating.
 *
 * Null means "print the German". It is returned for an empty result too: that
 * case is `pending`, which the badge labels from its own key rather than from
 * an outcome that does not exist.
 */
export function outcomeKey(result: string): TranslationKey | null {
  const normalised = result.trim().split(/\s+/).join(" ").toLowerCase()
  return OUTCOME_KEYS[normalised] ?? null
}
