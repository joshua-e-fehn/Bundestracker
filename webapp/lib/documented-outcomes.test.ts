import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { mergeEntries, type OutcomeEvent, outcomeLine, roleKey } from "@/lib/documented-outcomes"
import { t } from "@/lib/i18n"

/**
 * The profile sentences for documented roles and outcomes (ENG-371).
 *
 * The failure this guards is a sentence that claims more than the record:
 * "passed" for a law that was only adopted by the Bundestag, "adopted" for a
 * motion defeated by adopting the recommendation to reject it, a win colour on
 * a role, or an empty list worded as "no contribution".
 */

function event(partial: Partial<OutcomeEvent> & Pick<OutcomeEvent, "kind" | "date">): OutcomeEvent {
  return {
    outcome: null,
    gazetteReference: null,
    sourceUrl: null,
    documentNumber: null,
    ...partial,
  }
}

const taxBill = [
  event({ kind: "filed", date: "2025-06-03", documentNumber: "21/323" }),
  event({ kind: "decision", date: "2025-06-05", outcome: "referred" }),
  event({ kind: "recommendation", date: "2025-06-25", documentNumber: "21/629" }),
  event({ kind: "decision", date: "2025-06-26", outcome: "adoptedAmended" }),
  event({
    kind: "promulgation",
    date: "2025-07-18",
    gazetteReference: "BGBl I 2025, 161",
    sourceUrl: "https://www.recht.bund.de/eli/bund/BGBl_1/2025/161",
  }),
]

describe("outcomeLine", () => {
  test("a promulgated law says so, with its gazette reference", () => {
    const line = outcomeLine("Gesetzgebung", taxBill)
    expect(t(line.key, "de", line.values)).toBe("Gesetz verkündet (BGBl I 2025, 161)")
    expect(t(line.key, "en", line.values)).toBe("Law promulgated (BGBl I 2025, 161)")
    expect(line.event?.date).toBe("2025-07-18")
  })

  test("passed by the Bundestag is not promulgated", () => {
    const line = outcomeLine("Gesetzgebung", taxBill.slice(0, 4))
    expect(line.key).toBe("documented.outcome.bill.adoptedAmended")
    expect(t(line.key, "de")).not.toContain("verkündet")
  })

  test("a defeat by recommendation never reads as an adoption", () => {
    const line = outcomeLine("Antrag", [
      event({ kind: "filed", date: "2025-06-24" }),
      event({ kind: "decision", date: "2025-07-10", outcome: "rejectedOnRecommendation" }),
    ])
    expect(t(line.key, "de")).toBe(
      "Antrag abgelehnt (Beschlussempfehlung auf Ablehnung angenommen)",
    )
    expect(t(line.key, "en").startsWith("Motion rejected")).toBe(true)
  })

  test("a co-signed motion that passed", () => {
    const line = outcomeLine("Antrag", [
      event({ kind: "filed", date: "2026-09-23" }),
      event({ kind: "decision", date: "2026-10-09", outcome: "adopted" }),
    ])
    expect(`${t(roleKey("signatory", "Antrag"), "de")} · ${t(line.key, "de")}`).toBe(
      "Namentlich unterzeichnet · Antrag angenommen",
    )
  })

  test("an answered inquiry", () => {
    const line = outcomeLine("Kleine Anfrage", [
      event({ kind: "filed", date: "2026-11-20", documentNumber: "21/9305" }),
      event({ kind: "answer", date: "2026-12-04", documentNumber: "21/9581" }),
    ])
    expect(`${t(roleKey("signatory", "Kleine Anfrage"), "de")} · ${t(line.key, "de")}`).toBe(
      "Kleine Anfrage · Antwort der Bundesregierung erhalten",
    )
  })

  test("a referral is not an outcome once something later happened", () => {
    const line = outcomeLine("Antrag", [
      event({ kind: "decision", date: "2026-10-15", outcome: "referred" }),
      event({ kind: "recommendation", date: "2026-11-25" }),
    ])
    expect(line.key).toBe("documented.outcome.recommendationPublished")
  })

  test("pending is pending, and an unfetched dossier says so", () => {
    expect(outcomeLine("Kleine Anfrage", [event({ kind: "filed", date: "2026-11-20" })]).key).toBe(
      "documented.outcome.noAnswerYet",
    )
    expect(outcomeLine("Antrag", [event({ kind: "filed", date: "2026-11-20" })]).key).toBe(
      "documented.outcome.noDecisionYet",
    )
    const none = outcomeLine("Gesetzgebung", [])
    expect(none.key).toBe("documented.outcome.notFetched")
    expect(none.event).toBeNull()
  })
})

describe("roleKey", () => {
  test("a rapporteur is a rapporteur whatever the dossier", () => {
    expect(t(roleKey("rapporteur", "Gesetzgebung"), "de")).toBe("Berichterstattung")
    expect(t(roleKey("rapporteur", "Antrag"), "en")).toBe("Rapporteur")
  })
})

describe("the copy", () => {
  test("the explainer is report-impact.md §6, in both languages", () => {
    expect(t("documented.explainer", "de")).toContain(
      "Ein Beschluss beweist nicht, wer ihn bewirkt hat.",
    )
    expect(t("documented.explainer", "en")).toContain(
      "A decision does not prove which individual made it happen.",
    )
  })

  test("absence is not worded as no contribution", () => {
    expect(t("documented.empty", "de")).toContain("Keine zuordenbaren Einträge")
    expect(t("documented.empty", "de")).toContain("nicht, dass kein Beitrag")
    expect(t("documented.empty", "en")).toContain("does not mean no contribution")
  })

  test("the section draws no score, rank, badge or comparison", () => {
    // Against the component's code, comments and strings stripped — the
    // caveat key `documented.unscored` is the one place the word may appear.
    const source = readFileSync(
      new URL("../components/mp-documented-outcomes.tsx", import.meta.url).pathname,
      "utf8",
    )
    const code = source
      .replace(/\/\*\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "")
      .replace(/"[^"\n]*"/g, '""')
    for (const forbidden of [/score/i, /rank/i, /Badge/, /percent/i, /entries\.length\b(?! ===)/]) {
      expect(code).not.toMatch(forbidden)
    }
    // The one data-bound import is the documented-outcomes query.
    expect(source.match(/api\.\w+\.\w+/g)).toEqual(["api.dossiers.getDocumentedOutcomes"])
  })
})

describe("mergeEntries", () => {
  test("a dossier split across two pages is one entry, in its first place", () => {
    const pages = [
      { dipVorgangId: "a", roles: ["rapporteur-2026"] },
      { dipVorgangId: "b", roles: ["signatory"] },
      // Next page: the same dossier's older role, then a new one.
      { dipVorgangId: "a", roles: ["signatory-2025"] },
      { dipVorgangId: "c", roles: ["signatory"] },
    ]
    const merged = mergeEntries(pages)
    expect(merged.map((e) => e.dipVorgangId)).toEqual(["a", "b", "c"])
    expect(merged[0].roles).toEqual(["rapporteur-2026", "signatory-2025"])
  })
})
