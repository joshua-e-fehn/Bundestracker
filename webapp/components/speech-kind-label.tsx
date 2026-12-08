"use client"

import { useLocale } from "@/components/providers/locale-provider"

/**
 * What kind of turn a speech row is, when it is not an ordinary spoken speech.
 *
 * Two tags the pipeline stores per segment (ENG-362, ENG-364):
 *
 * - `zuProtokoll` — a speech or §31 GO-BT statement *submitted in writing* and
 *   printed in the protocol's annex. It was never delivered, so a reader seeing
 *   its word count beside a spoken speech should be told.
 * - `segmentKind: "fragestunde"` — a question-time turn: an MP's question or a
 *   government member's answer, printed outside any `<rede>`.
 *
 * Renders nothing for a plain speech, and for rows ingested before the tags
 * existed (both fields absent) — those predate the fix and are all spoken
 * `<rede>` segments or not-yet-re-ingested annex ones, so no label is the
 * honest default rather than a guess.
 */
export function SpeechKindLabel({
  zuProtokoll,
  segmentKind,
}: {
  zuProtokoll?: boolean
  segmentKind?: "rede" | "fragestunde" | "other"
}) {
  const { t } = useLocale()
  if (zuProtokoll) return <span>{t("mp.speechZuProtokoll")}</span>
  if (segmentKind === "fragestunde") return <span>{t("mp.speechFragestunde")}</span>
  return null
}
