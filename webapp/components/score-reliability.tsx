"use client"

import { useQuery } from "convex/react"
import { useLocale } from "@/components/providers/locale-provider"
import { api } from "@/convex/_generated/api"
import { formatNumber } from "@/lib/bundestag"
import { isPartyKey, partyByKey } from "@/lib/parties"
import { ESTIMATED_BELOW } from "@/lib/scoring"

/**
 * r_f per Fraktion for the current period — the split-half reliability of
 * initiatives that decides how much of that area is "geschätzt" (ENG-369).
 *
 * Published because it is the one data-derived parameter of the score that a
 * reader cannot reconstruct from an MP's own page: it says, per Fraktion, how
 * far its members' own initiative records are trusted. Read from the frozen
 * `scoreParameters` row the finalise step wrote, so the table is exactly what
 * the stored scores used.
 */
export function ScoreReliability() {
  const { t, locale } = useLocale()
  const wahlperiode = useQuery(api.mps.getCurrentWahlperiode, {})
  const parameters = useQuery(
    api.activityScores.getScoreParameters,
    typeof wahlperiode === "number" ? { wahlperiode } : "skip",
  )

  if (parameters === undefined) {
    return <div className="h-24 animate-pulse rounded-md bg-muted" />
  }
  if (parameters === null || parameters.reliability.length === 0) {
    return <p className="text-muted-foreground text-sm">{t("about.tracks.reliability.none")}</p>
  }

  return (
    <div className="flex flex-col gap-2">
      <table className="w-full max-w-md text-sm">
        <thead>
          <tr className="border-border/60 border-b text-left text-muted-foreground text-xs">
            <th className="py-1.5 font-medium">{t("about.tracks.column.fraktion")}</th>
            <th className="py-1.5 text-right font-medium">
              {t("about.tracks.reliability.column")}
            </th>
          </tr>
        </thead>
        <tbody>
          {parameters.reliability.map((row) => (
            <tr key={row.fraktion} className="border-border/40 border-b">
              <td className="py-1.5">
                {isPartyKey(row.fraktion) ? partyByKey(row.fraktion).label : row.fraktion}
              </td>
              <td className="py-1.5 text-right tabular-nums">
                {formatNumber(row.value, locale, 2)}
                {row.value < ESTIMATED_BELOW ? (
                  <span className="ml-2 text-muted-foreground text-xs">
                    {t("score.estimated", {
                      share: formatNumber(Math.round(row.value * 100), locale),
                    })}
                  </span>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-muted-foreground text-xs">
        {t("about.tracks.reliability.reference", {
          count: formatNumber(parameters.referenceSize, locale),
        })}
        {parameters.provisional ? ` · ${t("score.provisional")}` : ""}
      </p>
    </div>
  )
}
