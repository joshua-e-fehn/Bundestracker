/**
 * Documented absences from the mandate: a member who cannot exercise it, or
 * only in part, for a reason a public source states (illness, leave).
 *
 * ## Why a curated list, not attendance
 *
 * Attendance says *that* someone was missing, never *why*. A board that names
 * a member at its bottom without the reason reads as an accusation; a reason
 * inferred from attendance would be a claim about a real person's health. So
 * every entry is made by hand in a reviewed file
 * (pipeline/src/bundestrack/pipeline/mandate_absences.json) with a reason and
 * a source, the pattern `government_offices.json` set for offices, and the
 * pipeline only replays it into the `mandateAbsences` table.
 *
 * Statutory maternity leave is *not* listed there: the vote sheets publish it
 * per ballot (`isStatutoryLeave` in lib/scoring.ts) and the score already
 * excuses those ballots. This list is for what the sheets do not carry.
 *
 * ## What an entry does to the score
 *
 * The same as a short tenure (`belowExposureFloor`): the percentiles stay on
 * the profile, but the member is outside the reference distribution and has
 * no exact rank, so no board ranks them and no least-active list names them.
 * Their zeros would otherwise lower their Fraktion's mean, which is the
 * committee and initiatives reference for every colleague.
 */

export type AbsenceCategory = "health" | "parental_leave" | "other"

export type MandateAbsence = {
  mpInternalId: string
  wahlperiode: number
  reasonCategory: AbsenceCategory
  /** `full`: the mandate is not exercised at all. `partial`: attendance only
   * in part. */
  extent: "full" | "partial"
  startDate: string
  /** Inclusive, unlike an office's `endDate`: the last day of the absence. */
  endDate: string | null
  selfReported: boolean
  reasonDe: string
  reasonEn: string
  sourceUrl: string
  sourcePublisher: string
  sourceTitle: string
  sourceDate: string
}

type Dated = { startDate: string; endDate: string | null }

/** Whether an absence touches `[from, to]` (all ISO dates, both inclusive). */
export function absenceOverlaps(absence: Dated, from: string, to: string): boolean {
  return absence.startDate <= to && (absence.endDate === null || absence.endDate >= from)
}

/**
 * The absence to show for a window: a `full` one over a `partial` one, then
 * the latest to start. Null when none overlaps.
 */
export function absenceDuring<T extends Dated & { extent: "full" | "partial" }>(
  absences: ReadonlyArray<T>,
  from: string,
  to: string,
): T | null {
  let best: T | null = null
  for (const absence of absences) {
    if (!absenceOverlaps(absence, from, to)) continue
    if (
      best === null ||
      (absence.extent === "full" && best.extent !== "full") ||
      (absence.extent === best.extent && absence.startDate > best.startDate)
    ) {
      best = absence
    }
  }
  return best
}

/** Absences grouped by member. */
export function absencesByMember<T extends { mpInternalId: string }>(
  absences: ReadonlyArray<T>,
): Map<string, T[]> {
  const byMember = new Map<string, T[]>()
  for (const absence of absences) {
    const list = byMember.get(absence.mpInternalId) ?? []
    list.push(absence)
    byMember.set(absence.mpInternalId, list)
  }
  return byMember
}
