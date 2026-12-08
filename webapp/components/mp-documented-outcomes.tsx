"use client"

import { usePaginatedQuery } from "convex/react"
import { ExternalLinkIcon } from "lucide-react"
import { useMemo, useState } from "react"
import { CaveatNote } from "@/components/caveat-note"
import { FilterChips } from "@/components/filter-chips"
import { useLocale } from "@/components/providers/locale-provider"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { api } from "@/convex/_generated/api"
import { formatDate, safeExternalUrl } from "@/lib/bundestag"
import {
  DOCUMENTED_AREAS,
  type DossierArea,
  mergeEntries,
  outcomeLine,
  roleKey,
} from "@/lib/documented-outcomes"

/** Roles per page, and how many more each "load more" asks for. */
const PAGE = 10

/**
 * "Dokumentierte Beiträge und Ergebnisse" — documented roles beside outcomes.
 *
 * ## What this panel will not do
 *
 * No score, no rank, no badge, no comparison, no total (ENG-371). The research
 * behind it (report-impact.md) found that the records tell us *that* a named
 * person signed or reported on a paper and *what* became of it, never who made
 * it happen — and that the attribution gaps run in both directions: government
 * and coalition bills name nobody, while reports name more opposition than
 * coalition rapporteurs on promulgated bills. So each line is two facts joined
 * by a middle dot, neither coloured as a win nor a loss.
 *
 * ## Absence
 *
 * An empty list says "no attributable records in the data covered" and
 * explains why that is not "no contribution". It is the expected answer for a
 * minister or a coalition member whose work is filed corporately.
 */
export function MPDocumentedOutcomes({
  mpInternalId,
  wahlperiode,
}: {
  mpInternalId: string
  wahlperiode: number
}) {
  const { t, locale } = useLocale()
  const [areas, setAreas] = useState<DossierArea[]>([])
  const area = areas[0]
  // A cursor, not a growing limit: the query caps a page, so a limit raised
  // past the cap would keep offering "load more" and return the same rows.
  // Changing `area` changes the args, which restarts the pager.
  const { results, status, loadMore } = usePaginatedQuery(
    api.dossiers.getDocumentedOutcomes,
    { mpInternalId, wahlperiode, area },
    { initialNumItems: PAGE },
  )
  const entries = useMemo(() => mergeEntries(results), [results])

  return (
    <Card>
      <CardHeader className="flex flex-col gap-2">
        <CardTitle as="h2">{t("documented.title")}</CardTitle>
        <p className="text-muted-foreground text-sm leading-relaxed">{t("documented.explainer")}</p>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <CaveatNote>{t("documented.unscored")}</CaveatNote>

        <FilterChips
          options={DOCUMENTED_AREAS.map((value) => ({
            value,
            label: t(`documented.filter.${value}`),
          }))}
          selected={areas}
          // Single-select, like the feed's type chips: one area or all.
          onChange={(next) => setAreas(next.slice(-1))}
          allLabel={t("documented.filter.all")}
          label={t("documented.filterLabel")}
        />

        {status === "LoadingFirstPage" ? (
          <div className="h-24 animate-pulse rounded-md bg-muted" />
        ) : entries.length === 0 ? (
          <p className="text-muted-foreground text-sm leading-relaxed">{t("documented.empty")}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-border">
            {entries.map((entry) => {
              const outcome = outcomeLine(entry.vorgangstyp, entry.events)
              const outcomeHref = safeExternalUrl(outcome.event?.sourceUrl)
              const [latestRole] = entry.roles
              const roleHref = safeExternalUrl(latestRole?.sourceUrl)
              const truncated = entry.roles.some((role) => role.linksTruncated)
              const roleLabels = [
                ...new Set(entry.roles.map((r) => t(roleKey(r.role, entry.vorgangstyp)))),
              ]
              return (
                <li
                  key={entry.dipVorgangId}
                  className="flex flex-col gap-1.5 py-3 first:pt-0 last:pb-0"
                >
                  <p className="font-medium text-sm leading-snug">
                    {roleLabels.join(" · ")}
                    <span aria-hidden="true"> · </span>
                    <span className="sr-only">: </span>
                    {t(outcome.key, outcome.values)}
                  </p>
                  <p className="text-sm leading-snug">{entry.title}</p>
                  <div className="flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground text-xs">
                    {outcome.event ? <span>{formatDate(outcome.event.date, locale)}</span> : null}
                    {latestRole?.documentNumber ? (
                      <span>{t("documented.namedOn", { number: latestRole.documentNumber })}</span>
                    ) : null}
                    {entry.status ? (
                      <span>{t("documented.status", { status: entry.status })}</span>
                    ) : null}
                    {entry.initiative.length > 0 ? (
                      <span>
                        {t("documented.initiative", { initiative: entry.initiative.join(", ") })}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
                    {roleHref ? (
                      <SourceLink href={roleHref} label={latestRole.documentNumber} />
                    ) : null}
                    {outcomeHref && outcomeHref !== roleHref ? (
                      <SourceLink
                        href={outcomeHref}
                        label={
                          outcome.event?.kind === "promulgation"
                            ? (outcome.values?.reference ?? null)
                            : (outcome.event?.documentNumber ?? null)
                        }
                      />
                    ) : null}
                  </div>
                  {truncated ? (
                    <p className="text-muted-foreground text-xs">{t("documented.truncated")}</p>
                  ) : null}
                </li>
              )
            })}
          </ul>
        )}

        {status === "CanLoadMore" || status === "LoadingMore" ? (
          <button
            type="button"
            disabled={status === "LoadingMore"}
            onClick={() => loadMore(PAGE)}
            className="self-start text-sm underline underline-offset-4 hover:text-foreground"
          >
            {t("documented.showMore")}
          </button>
        ) : null}
      </CardContent>
    </Card>
  )
}

/** An official document link. `href` has passed `safeExternalUrl`. */
function SourceLink({ href, label }: { href: string; label: string | null }) {
  const { t } = useLocale()
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 underline decoration-border underline-offset-4 hover:decoration-foreground"
    >
      {label ? `${t("documented.viewSource")} (${label})` : t("documented.viewSource")}
      <ExternalLinkIcon className="size-3" aria-hidden="true" />
    </a>
  )
}
