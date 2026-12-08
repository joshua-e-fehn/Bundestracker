"use client"

import { useQuery } from "convex/react"
import { ExternalLink } from "lucide-react"
import { useLocale } from "@/components/providers/locale-provider"
import { Badge } from "@/components/ui/badge"
import { api } from "@/convex/_generated/api"
import type { MandateAbsence } from "@/lib/absences"
import { formatDate } from "@/lib/format"
import type { Locale } from "@/lib/i18n"
import { t } from "@/lib/i18n"

/**
 * A documented absence, said where the member is named: the reason, the
 * period, and the source it rests on (lib/absences.ts).
 *
 * The reason always comes with its source. "Mandat ruht" without a source is
 * an assertion about a person's health; with one, it is a citation.
 */

/** "Grund: …" plus the dates, in the reader's language. */
function reasonLine(absence: MandateAbsence, locale: Locale): string {
  const reason = locale === "en" ? absence.reasonEn : absence.reasonDe
  return t("absence.reason", locale, { reason })
}

function periodLine(absence: MandateAbsence, locale: Locale): string {
  const from = formatDate(absence.startDate, locale)
  return absence.endDate === null
    ? t("absence.since", locale, { from })
    : t("absence.between", locale, { from, to: formatDate(absence.endDate, locale) })
}

function sourceLine(absence: MandateAbsence, locale: Locale): string {
  return t("absence.source", locale, {
    publisher: absence.sourcePublisher,
    date: formatDate(absence.sourceDate, locale),
  })
}

function headline(absence: MandateAbsence, locale: Locale): string {
  return t(absence.extent === "full" ? "absence.full" : "absence.partial", locale)
}

/**
 * The compact form for a ranking row: the headline as a badge linking to the
 * source, with the reason and source in its title for hover and assistive
 * technology.
 */
export function AbsenceBadge({
  absence,
  locale,
}: {
  absence: MandateAbsence | null | undefined
  locale: Locale
}) {
  if (!absence) return null
  const label = [
    headline(absence, locale),
    reasonLine(absence, locale),
    absence.selfReported ? t("absence.selfReported", locale) : null,
    sourceLine(absence, locale),
  ]
    .filter(Boolean)
    .join(" — ")
  return (
    <Badge variant="secondary" asChild>
      <a href={absence.sourceUrl} target="_blank" rel="noreferrer" title={label} aria-label={label}>
        {headline(absence, locale)}
      </a>
    </Badge>
  )
}

/** Every absence of one member in one period, as a note on the profile. */
export function MandateAbsenceNote({
  mpInternalId,
  wahlperiode,
}: {
  mpInternalId: string
  wahlperiode: number
}) {
  const { locale } = useLocale()
  const absences = useQuery(api.mandateAbsences.getMandateAbsences, { mpInternalId, wahlperiode })
  if (!absences || absences.length === 0) return null
  return (
    <section
      aria-label={t("absence.title", locale)}
      className="flex flex-col gap-3 rounded-lg border border-border bg-muted/40 p-4 text-sm"
    >
      {absences.map((absence) => (
        <div key={absence.startDate} className="flex flex-col gap-1">
          <p className="font-medium">
            {headline(absence, locale)}
            <span className="font-normal text-muted-foreground">
              {" "}
              · {periodLine(absence, locale)}
            </span>
          </p>
          <p>
            {reasonLine(absence, locale)}
            {absence.selfReported ? (
              <span className="text-muted-foreground"> ({t("absence.selfReported", locale)})</span>
            ) : null}
          </p>
          <a
            href={absence.sourceUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-muted-foreground text-xs underline-offset-4 hover:underline"
          >
            {sourceLine(absence, locale)}: {locale === "en" ? "“" : "„"}
            {absence.sourceTitle}
            {locale === "en" ? "”" : "“"}
            <ExternalLink className="size-3" aria-hidden="true" />
          </a>
        </div>
      ))}
      <p className="text-muted-foreground text-xs leading-relaxed">
        {t("absence.scoreNote", locale)}
      </p>
    </section>
  )
}
