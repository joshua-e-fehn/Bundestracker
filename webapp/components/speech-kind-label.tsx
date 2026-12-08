"use client"

import { useLocale } from "@/components/providers/locale-provider"
import type { Doc } from "@/convex/_generated/dataModel"

type SegmentKind = NonNullable<Doc<"speeches">["segmentKind"]>

/**
 * What kind of turn a speech row is, when it is not an ordinary spoken speech.
 *
 * Two tags the pipeline stores per segment (ENG-362, ENG-364):
 *
 * - `zuProtokoll` — a speech or §31 GO-BT statement *submitted in writing* and
 *   printed in the protocol's annex. It was never delivered, so a reader seeing
 *   its word count beside a spoken speech should be told.
 * - `segmentKind` — question time, by agenda item: `fragestunde` (an MP's
 *   tabled oral question or a Parl. Staatssekretär's answer) or
 *   `regierungsbefragung` (a minister answering MPs' questions).
 *
 * Renders nothing for a plain speech, and for rows ingested before the tags
 * existed (both fields absent) — those are not yet re-ingested, so no label is
 * the honest default rather than a guess.
 */
export function SpeechKindLabel({
  zuProtokoll,
  segmentKind,
}: {
  zuProtokoll?: boolean
  segmentKind?: SegmentKind
}) {
  const { t } = useLocale()
  if (zuProtokoll) return <span>{t("mp.speechZuProtokoll")}</span>
  if (segmentKind === "fragestunde") return <span>{t("mp.speechFragestunde")}</span>
  if (segmentKind === "regierungsbefragung") {
    return <span>{t("mp.speechRegierungsbefragung")}</span>
  }
  return null
}
