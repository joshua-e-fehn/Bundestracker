"use client"

import { CaveatNote } from "@/components/caveat-note"
import { Badge } from "@/components/ui/badge"
import { Progress } from "@/components/ui/progress"
import { formatNumber } from "@/lib/bundestag"
import type { GovernmentDetail, GovernmentTier } from "@/lib/government-score"
import type { Locale, TranslationKey } from "@/lib/i18n"
import { t } from "@/lib/i18n"

/**
 * "Regierungsarbeit im Parlament" on an office holder's profile (ENG-370).
 *
 * Shown in place of committee work and own initiatives for a member in
 * executive office: the office title as a badge, the two sub-areas with their
 * percentile and weight, who they are compared with, the tenure blend when
 * the office covered only part of the period, and — always — the disclosure
 * that ministry work leaves no public record, so the number is read as
 * parliamentary accountability rather than as a verdict on governing.
 *
 * Its own component rather than rows inside the area breakdown, so the
 * breakdown's four backbench areas stay one list and the government area,
 * which has a different construction per tier, explains itself in one place.
 */

const PART_LABELS: Record<GovernmentTier, Record<"A" | "B", TranslationKey>> = {
  cabinet: { A: "gov.part.cabinet.A", B: "gov.part.cabinet.B" },
  answering: { A: "gov.part.answering.A", B: "gov.part.answering.B" },
  delegate: { A: "gov.part.delegate.A", B: "gov.part.delegate.B" },
}

const PEERS: Record<GovernmentTier, TranslationKey> = {
  cabinet: "gov.peers.cabinet",
  answering: "gov.peers.answering",
  delegate: "gov.peers.delegate",
}

/** The office title, with the "eingeschränkte Datenlage" label beside it
 * where the answers part cannot be measured. */
export function GovernmentOfficeBadge({
  government,
  locale,
}: {
  government: Pick<GovernmentDetail, "title" | "ministry" | "limitedData">
  locale: Locale
}) {
  return (
    <span className="flex flex-wrap items-center gap-2">
      <Badge variant="outline" title={government.ministry ?? undefined}>
        {government.title}
      </Badge>
      {government.limitedData ? (
        <Badge variant="secondary" className="font-normal" title={t("gov.limitedDataHint", locale)}>
          {t("gov.limitedData", locale)}
        </Badge>
      ) : null}
    </span>
  )
}

export function GovernmentWork({
  government,
  locale,
}: {
  government: GovernmentDetail
  locale: Locale
}) {
  const partial = government.share < 1 && government.backbenchScore !== null
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium text-sm">{t("gov.area", locale)}</h3>
        <GovernmentOfficeBadge government={government} locale={locale} />
      </div>
      <p className="text-muted-foreground text-xs">{t(PEERS[government.tier], locale)}</p>
      <ul className="flex flex-col gap-3">
        {government.parts.map((part) => (
          <li key={part.part} className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
              <span className="text-sm">{t(PART_LABELS[government.tier][part.part], locale)}</span>
              <span className="text-muted-foreground text-xs tabular-nums">
                {t("gov.partValue", locale, {
                  value: formatNumber(part.percentile, locale, 1),
                  weight: formatNumber(part.weight, locale),
                })}
              </span>
            </div>
            <Progress value={Math.max(0, Math.min(100, part.percentile))} />
          </li>
        ))}
      </ul>
      {partial ? (
        <p className="text-muted-foreground text-xs leading-relaxed">
          {t("gov.share", locale, {
            share: formatNumber(Math.round(government.share * 100), locale),
            government: formatNumber(government.score, locale, 1),
            backbench: formatNumber(government.backbenchScore as number, locale, 1),
          })}
        </p>
      ) : null}
      <CaveatNote>{t("gov.disclosure", locale)}</CaveatNote>
    </section>
  )
}
