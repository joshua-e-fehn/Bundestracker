import { describe, expect, test } from "bun:test"
import { type GroupableEvent, groupFeedEvents } from "./feed-grouping"
import { type ScorableEvent, scoreEvent, scoreGroup, sortableScore } from "./feed-scoring"
import { formatCredit } from "./format"

/**
 * Tests for the feed's per-event score contribution.
 *
 * Two groups of these carry the weight, and neither is the arithmetic.
 *
 * The first is the **cross-module equivalence** the whole derivation rests on:
 * the pipeline writes `aktivitaetsart` into a feed event's `title`, and
 * `bucketFor` — written against `aktivitaetsart` — is applied to that title
 * here. Nothing in either file references the other, so a pipeline change that
 * put a friendlier label in `title` would leave this module silently bucketing
 * prose into `other` and every Anfrage in the feed would stop showing a score.
 * The typecheck cannot see it; only a test pinning real `aktivitaetsart` values
 * can.
 *
 * The second is the **refusals**. Votes, speeches and committee work carry no
 * per-record score for structural reasons lib/scoring.ts sets out, and the
 * failure mode of getting these wrong is the bad one: a plausible number
 * attached to a record that does not support it. `0` is a measurement and these
 * are not zero, so the assertions below are that they are `unscorable` — not
 * that they are small.
 */

function event(overrides: Partial<ScorableEvent> = {}): ScorableEvent {
  return {
    eventType: "question",
    // The pipeline writes the raw `aktivitaetsart` here — see the module header.
    title: "Kleine Anfrage",
    ...overrides,
  }
}

describe("scoreEvent — the kinds that earn a credit", () => {
  test("a lone document credits its author 1 towards initiatives", () => {
    expect(scoreEvent(event())).toEqual({ kind: "scored", area: "initiatives", points: 1 })
    expect(scoreEvent(event({ eventType: "bill", title: "Gesetzentwurf" }))).toEqual({
      kind: "scored",
      area: "initiatives",
      points: 1,
    })
  })

  test("a co-signed document credits each of N signers 1/N", () => {
    expect(scoreEvent(event({ eventType: "motion", title: "Antrag" }), 4)).toEqual({
      kind: "scored",
      area: "initiatives",
      points: 0.25,
    })
  })

  test("an own question credits 1 whatever the Drucksache's size", () => {
    // A weekly `Schriftliche Fragen` Drucksache collects hundreds of members'
    // individual questions — they are not co-signers of each other's.
    expect(scoreEvent(event({ eventType: "activity", title: "Frage" }), 40)).toEqual({
      kind: "scored",
      area: "initiatives",
      points: 1,
    })
  })

  test("a rapporteurship credits committee work, not initiatives", () => {
    // The pipeline files `Berichterstattung` under `motion`; the score does not.
    expect(scoreEvent(event({ eventType: "motion", title: "Berichterstattung" }), 5)).toEqual({
      kind: "scored",
      area: "committee",
      points: 1,
    })
  })
})

describe("scoreEvent — what must never carry a number", () => {
  test("a vote is a rate, not a per-ballot count", () => {
    // `voteParticipation` is a 0…1 rate scaled by 100. The same ballot is worth
    // 100/40 in a busy month and 100/3 in a quiet one, so no number belongs to
    // the single event.
    expect(scoreEvent(event({ eventType: "vote", title: "Abstimmung" }))).toEqual({
      kind: "unscorable",
      reason: "rate",
    })
  })

  test("a speech is weighted per word, and the count is not on the event", () => {
    // The feed event's description is German prose — "812 Wörter in 3
    // Redebeiträgen" — so parsing a number back out would make the score depend
    // on a sentence's wording.
    expect(scoreEvent(event({ eventType: "speech", title: "90. Sitzung" }))).toEqual({
      kind: "unscorable",
      reason: "perWord",
    })
  })

  test("committee work is a standing count with no dated records", () => {
    expect(scoreEvent(event({ eventType: "committee", title: "Ausschuss" }))).toEqual({
      kind: "unscorable",
      reason: "standing",
    })
  })

  test("a speech never scores, whatever its title looks like", () => {
    // The guard is on the event *type*, not the title. A speech event whose
    // title happens to contain "Rede" must not fall through to the title-based
    // path and pick up the per-word weight as if it were a per-record one.
    for (const title of ["Rede", "Rede (zu Protokoll gegeben)", "Zwischenfrage"]) {
      expect(scoreEvent(event({ eventType: "speech", title })), title).toEqual({
        kind: "unscorable",
        reason: "perWord",
      })
    }
  })
})

describe("scoreEvent — the catch-all, bucketed by its title", () => {
  /**
   * The equivalence this module depends on, pinned against the `aktivitaetsart`
   * values §3.5 documents.
   *
   * `event_type_for` in the pipeline routes recognised kinds to a typed event,
   * so these arrive as `activity` only when its patterns miss — but `bucketFor`
   * still has to agree about what they are, because that is the function the
   * real score uses. If these two ever disagree, the feed reports a different
   * contribution than the score it claims to explain.
   */
  test("recognised activity kinds credit exactly as the scorer credits them", () => {
    for (const title of [
      "Kleine Anfrage",
      "Große Anfrage",
      "Antrag",
      "Entschließungsantrag",
      "Gesetzentwurf",
    ]) {
      expect(scoreEvent(event({ eventType: "activity", title })), title).toEqual({
        kind: "scored",
        area: "initiatives",
        points: 1,
      })
    }
  })

  test("supplementary questions and government answers are recognised and not counted", () => {
    for (const title of ["Zusatzfrage", "Antwort"]) {
      expect(scoreEvent(event({ eventType: "activity", title })), title).toEqual({
        kind: "unscorable",
        reason: "notCounted",
      })
    }
  })

  test("a spoken intervention buckets with speeches and so carries no per-record score", () => {
    // `bucketFor` sends `Zwischenfrage` to `speeches` — checked before `anfrage`,
    // which it contains as a substring. Reaching this module as an untyped
    // `activity`, it must still refuse a number: the speech weight is per word.
    for (const title of ["Zwischenfrage", "Kurzintervention"]) {
      expect(scoreEvent(event({ eventType: "activity", title })), title).toEqual({
        kind: "unscorable",
        reason: "perWord",
      })
    }
  })

  test("an unrecognised kind is surfaced, not scored as zero", () => {
    // §3.5: `aktivitaetsart` is an open string with no published value list, so
    // this is reachable rather than theoretical. A kind nobody has weighted yet
    // is an unanswered question; rendering it as 0,0 would present it as a
    // measurement. convex/activities.ts counts these for the same reason.
    expect(scoreEvent(event({ eventType: "activity", title: "Etwas ganz Neues" }))).toEqual({
      kind: "unscorable",
      reason: "unrecognised",
    })
  })

  test("a `Bericht` is not a rapporteurship", () => {
    expect(scoreEvent(event({ eventType: "activity", title: "Bericht" }))).toEqual({
      kind: "unscorable",
      reason: "unrecognised",
    })
  })
})

describe("scoreGroup", () => {
  test("a joint document totals one credit, split across its signers", () => {
    const score = scoreGroup({ eventType: "question", title: "Kleine Anfrage", count: 40 })
    expect(score.total).toBe(1)
    expect(score.count).toBe(40)
    expect(score.per).toEqual({ kind: "scored", area: "initiatives", points: 1 / 40 })
  })

  test("a lone event is a group of one and totals its own credit", () => {
    expect(scoreGroup({ eventType: "motion", title: "Antrag", count: 1 }).total).toBe(1)
  })

  test("an unscorable row has no total, rather than a total of zero", () => {
    const score = scoreGroup({ eventType: "vote", title: "Abstimmung", count: 1 })
    expect(score.total).toBeNull()
    expect(score.per).toEqual({ kind: "unscorable", reason: "rate" })
  })

  test("floating-point drift is rounded away", () => {
    // 1/3 × 3 is 0.9999999999999999 unrounded.
    expect(scoreGroup({ eventType: "question", title: "Kleine Anfrage", count: 3 }).total).toBe(1)
  })

  test("a zero count is treated as one signer, not a division by zero", () => {
    expect(scoreGroup({ eventType: "question", title: "Kleine Anfrage", count: 0 }).total).toBe(0)
  })
})

describe("the invariant scoreGroup depends on", () => {
  /**
   * That every member of a real group scores identically.
   *
   * `scoreGroup` multiplies rather than sums, which is only correct because
   * `groupKey` contains both fields `scoreEvent` reads (`eventType` and
   * `title`). Nothing in either module states that dependency in code, so this
   * runs the *real* grouper and checks it holds — a grouping key that dropped
   * `title` would make the multiplication silently report a wrong total, and
   * this is what would catch it.
   */
  test("every actor in a real group scores the same as the group's own fields", () => {
    const base = {
      eventType: "question" as const,
      date: "2026-07-14",
      title: "Kleine Anfrage",
      description: "Stand der Digitalisierung",
      referenceType: "dipAktivitaet",
      fraktion: "SPD",
      photoUrl: null,
    }
    const events: GroupableEvent[] = [
      { ...base, id: "e1", mpInternalId: "bt-1", referenceId: "akt-1", name: "A" },
      { ...base, id: "e2", mpInternalId: "bt-2", referenceId: "akt-2", name: "B" },
      // A different document, so a second group — the case that would hide a
      // key change if only one group existed.
      { ...base, id: "e3", mpInternalId: "bt-3", referenceId: "akt-3", name: "C", title: "Antrag" },
    ]

    const groups = groupFeedEvents(events)
    expect(groups).toHaveLength(2)

    for (const group of groups) {
      const groupScore = scoreEvent(group)
      for (const actor of group.actors) {
        // Re-score from the originating event rather than from the group, so
        // this compares two independently derived answers.
        const source = events.find((e) => e.mpInternalId === actor.mpInternalId)
        expect(source, actor.mpInternalId).toBeDefined()
        if (source) expect(scoreEvent(source), actor.mpInternalId).toEqual(groupScore)
      }
    }
  })
})

describe("sortableScore", () => {
  test("an unscorable row sorts as zero", () => {
    // Sorting needs a total order and "cannot be apportioned" has to land
    // somewhere. Display must branch on `total === null` instead.
    expect(
      sortableScore({ per: { kind: "unscorable", reason: "rate" }, total: null, count: 1 }),
    ).toBe(0)
  })

  test("a scored row sorts on its total", () => {
    expect(
      sortableScore({
        per: { kind: "scored", area: "initiatives", points: 0.5 },
        total: 1,
        count: 2,
      }),
    ).toBe(1)
  })
})

describe("formatCredit", () => {
  // A credit is printed beside every feed entry. With more than 200
  // signatories a 1/N share is under 0.005, which two decimals printed as "+0".
  test("a 1/N share of a document with 209 signatories is not printed as 0", () => {
    expect(formatCredit(1 / 209, "en")).toBe("0.0048")
    expect(formatCredit(1 / 209, "de")).toBe("0,0048")
    expect(formatCredit(1 / 735, "en")).not.toBe("0")
  })

  test("ordinary shares and whole credits keep their short form", () => {
    expect(formatCredit(1 / 40, "en")).toBe("0.025")
    expect(formatCredit(0.5, "en")).toBe("0.5")
    expect(formatCredit(1, "en")).toBe("1")
    expect(formatCredit(12.345, "en")).toBe("12.35")
    expect(formatCredit(1234, "de")).toBe("1.234")
    expect(formatCredit(0, "en")).toBe("0")
    expect(formatCredit(Number.NaN, "en")).toBe("—")
  })
})
