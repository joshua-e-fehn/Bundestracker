"use client"

import { Badge } from "@/components/ui/badge"
import { Progress } from "@/components/ui/progress"
import { formatNumber, formatPercent } from "@/lib/bundestag"
import type { Locale, TranslationKey } from "@/lib/i18n"
import { t } from "@/lib/i18n"
import {
  areaWeightOf,
  type ScoreBreakdown as Counts,
  DEFAULT_WEIGHTS,
  GOVERNMENT_AREA,
  type OfficeMark,
  reweight,
  SCORE_AREAS,
  SCORE_COMPONENTS,
  type ScoreArea,
  type ScoreComponent,
  type ScoreWeights,
} from "@/lib/scoring"
import { cn } from "@/lib/utils"

/**
 * An activity score, taken apart into its four areas (ENG-368).
 *
 * Each row is one area's percentile — "more active than X % of the comparison
 * group" — with the weight it carries. The total is their weighted mean, so a
 * bar's length is directly comparable across rows, which the old seven
 * components (words beside a 0…1 rate) never were.
 *
 * Re-weighting is `reweight` from lib/scoring.ts over the stored percentiles:
 * initiatives keep their stored, shrunk value, because the reliability
 * parameters are frozen at the default weights and are never re-estimated in
 * the browser.
 */

/** The shape `activityScores.areaScores` stores (convex/schema.ts). */
export type StoredAreaScores = {
  areas: Array<{ area: string; weight: number; percentile: number; raw: number }>
  initiatives: { measured: number; reliability: number; estimated: boolean } | null
  office: OfficeMark
  inReference: boolean
  rank: number | null
  rankedCount: number
  provisional: boolean
}

/** Area labels, shared with `WeightControls` and the method page so a slider,
 * a bar and a definition cannot end up named differently. */
export const SCORE_AREA_LABELS: Record<ScoreArea, TranslationKey> = {
  speaking: "score.area.speaking",
  committee: "score.area.committee",
  initiatives: "score.area.initiatives",
  voting: "score.area.voting",
}

/** What each area counts, in the reader's words. */
export const SCORE_AREA_MEASURES: Record<ScoreArea, TranslationKey> = {
  speaking: "score.area.speaking.measures",
  committee: "score.area.committee.measures",
  initiatives: "score.area.initiatives.measures",
  voting: "score.area.voting.measures",
}

/** The recorded counts' labels — shown beneath the areas as the raw record. */
export const SCORE_COMPONENT_LABELS: Record<ScoreComponent, TranslationKey> = {
  motions: "score.component.motions",
  speeches: "score.component.speeches",
  questions: "score.component.questions",
  reports: "score.component.reports",
  voteParticipation: "score.component.voteParticipation",
  committees: "score.component.committees",
  billSponsorships: "score.component.billSponsorships",
}

/** `voteParticipation` is a 0…1 rate; the other six are counts. */
export function formatRawComponent(component: ScoreComponent, raw: number, locale: Locale): string {
  if (component === "voteParticipation") return formatPercent(raw, locale)
  return formatNumber(raw, locale)
}

function isArea(area: string): area is ScoreArea {
  return (SCORE_AREAS as readonly string[]).includes(area)
}

/** A row's label: the four areas, plus an office holder's government area
 * (ENG-370), which replaces committee work and own initiatives. */
function areaLabel(area: string): TranslationKey | null {
  if (isArea(area)) return SCORE_AREA_LABELS[area]
  return area === GOVERNMENT_AREA ? "gov.area" : null
}

/** The office badge — "Regierungsamt" / "Präsidium" — or nothing. */
export function OfficeBadge({ office, locale }: { office: OfficeMark; locale: Locale }) {
  if (office === null) return null
  return (
    <Badge variant="outline" title={t("score.office.hint", locale)}>
      {t(office === "government" ? "score.office.government" : "score.office.praesidium", locale)}
    </Badge>
  )
}

export function ScoreBreakdown({
  scores,
  counts,
  weights,
  locale,
  className,
}: {
  scores: StoredAreaScores
  /** The window's recorded counts, listed beneath the areas. */
  counts?: Counts
  /** Custom weights; omitted shows the stored default weights. */
  weights?: ScoreWeights
  locale: Locale
  className?: string
}) {
  const rows = scores.areas.filter((row) => areaLabel(row.area) !== null)
  // The weight `reweight` gives the row, so the shares shown add up to the
  // total shown: a stored weight scaled by custom ÷ default for its area. An
  // office holder's stored weights are not the defaults (30/60/10).
  const weightOf = (area: string, stored: number) => {
    if (!weights) return stored
    const base = areaWeightOf(area, DEFAULT_WEIGHTS)
    const custom = areaWeightOf(area, weights)
    return base > 0 ? stored * (custom / base) : custom
  }
  const weightSum = rows.reduce((sum, row) => sum + weightOf(row.area, row.weight), 0)

  return (
    <div className={cn("flex flex-col gap-5", className)}>
      <ul className="flex flex-col gap-4">
        {rows.map((row) => {
          const area = row.area
          const label = areaLabel(area) as TranslationKey
          const weight = weightOf(area, row.weight)
          const share = weightSum > 0 ? (weight / weightSum) * 100 : 0
          const initiatives = area === "initiatives" ? scores.initiatives : null
          return (
            <li key={area} className="flex flex-col gap-1.5">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                <span className="flex flex-wrap items-center gap-2 font-medium text-sm">
                  {t(label, locale)}
                  {initiatives?.estimated ? (
                    <Badge
                      variant="secondary"
                      className="font-normal"
                      title={t("score.estimatedHint", locale, {
                        reliability: formatNumber(initiatives.reliability, locale, 2),
                      })}
                    >
                      {t("score.estimated", locale, {
                        share: formatNumber(Math.round(initiatives.reliability * 100), locale),
                      })}
                    </Badge>
                  ) : null}
                  {area === "initiatives" && scores.provisional ? (
                    <Badge
                      variant="outline"
                      className="font-normal"
                      title={t("score.provisionalHint", locale)}
                    >
                      {t("score.provisional", locale)}
                    </Badge>
                  ) : null}
                </span>
                <span className="text-muted-foreground text-xs tabular-nums">
                  {t("score.areaPercentile", locale, {
                    value: formatNumber(row.percentile, locale, 1),
                  })}{" "}
                  · {t("score.areaWeight", locale, { value: formatNumber(share, locale, 0) })}
                </span>
              </div>
              <Progress
                value={Math.max(0, Math.min(100, row.percentile))}
                aria-label={t(label, locale)}
              />
            </li>
          )
        })}
      </ul>

      {counts ? (
        <dl className="grid grid-cols-2 gap-x-4 gap-y-1 border-border/60 border-t pt-3 text-xs sm:grid-cols-3">
          {SCORE_COMPONENTS.map((component) => (
            <div key={component} className="flex items-baseline justify-between gap-2">
              <dt className="text-muted-foreground">
                {t(SCORE_COMPONENT_LABELS[component], locale)}
              </dt>
              <dd className="tabular-nums">
                {formatRawComponent(component, counts[component].raw, locale)}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
    </div>
  )
}

/** The total under `weights`, or the stored total when none are given. */
export function totalFor(
  scores: StoredAreaScores,
  storedTotal: number,
  weights?: ScoreWeights,
): number {
  if (!weights) return storedTotal
  return reweight(scores.areas, weights)
}
