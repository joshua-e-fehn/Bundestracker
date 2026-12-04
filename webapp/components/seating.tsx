"use client"

import { useQuery } from "convex/react"
import { useState } from "react"
import { CaveatNote } from "@/components/caveat-note"
import { ColorModeToggle } from "@/components/color-mode-toggle"
import { useLocale } from "@/components/providers/locale-provider"
import { usePeriod } from "@/components/providers/period-provider"
import { SeatingLegend } from "@/components/seating-legend"
import { SeatingMap, type SeatingMapSeat } from "@/components/seating-map"
import { Skeleton } from "@/components/ui/skeleton"
import { api } from "@/convex/_generated/api"
import { formatCount } from "@/lib/format"
import { isCurrentPeriod } from "@/lib/period"
import { DEFAULT_SEATING_MODE, type SeatingColorMode, seatingMode } from "@/lib/seating"

/**
 * The seating page's client half: mode state, the two queries, and the states
 * around them.
 *
 * Same split as `components/rankings.tsx` — the route is a server component and
 * everything with a subscription or a `useState` lives below this boundary, so
 * what ships as JS is the map rather than the page.
 *
 * ## Loading, empty and generated are three different things
 *
 * `undefined` is Convex still loading; `[]` is a real answer. And an empty arc
 * has its own cause worth naming: the seating rows are *derived*, by
 * `seating/generate`, from a roster that must be ingested first. So a deployment
 * can hold a full roster and no seats — which is not an error and not "the
 * Bundestag is empty", and the empty state says which. Every section in this app
 * distinguishes loading from loaded-and-empty for the same reason.
 */
export function Seating({ wahlperiode }: { wahlperiode: number }) {
  const { t, locale } = useLocale()
  // The sitting period, so the historical case can be answered honestly — see
  // the note beside the caveat below.
  const { current } = usePeriod()
  const [mode, setMode] = useState<SeatingColorMode>(DEFAULT_SEATING_MODE)

  const seats = useQuery(api.seating.getSeatingWithMPs, { wahlperiode })
  const fractionSizes = useQuery(api.mps.getFractionSizes, { wahlperiode })

  const definition = seatingMode(mode)

  if (seats === undefined) {
    return (
      <output className="flex flex-col gap-4" aria-live="polite">
        <span className="sr-only">{t("common.loading")}</span>
        <Skeleton className="h-10 w-full max-w-md rounded-md" />
        {/* Roughly the arc's aspect ratio, so the page does not jump when the
            chamber arrives. */}
        <Skeleton className="aspect-[2/1] w-full rounded-lg" />
      </output>
    )
  }

  if (seats.length === 0) {
    return (
      <div className="flex flex-col gap-2 rounded-lg border border-border border-dashed p-8 text-center">
        <p className="text-muted-foreground text-sm">{t("seating.empty")}</p>
        <p className="text-muted-foreground text-xs">{t("seating.emptyHint")}</p>
      </div>
    )
  }

  const rows: SeatingMapSeat[] = seats.map((entry) => ({
    mpInternalId: entry.mpInternalId,
    name: entry.name,
    fraktion: entry.fraktion,
    constituency: entry.constituency,
    // `?? null` so a backend that predates this field — the deploy window, and
    // any preview pointed at an older deployment — yields the same "not
    // recorded" the schema means by null, rather than an `undefined` that the
    // tooltip's narrowing would have to guard separately. See `SeatTooltipData`.
    profession: entry.profession ?? null,
    // Both fields cross, and the tooltip picks between them through
    // `occupationOf` — the same rule the roster table and the profile use, so
    // the same member cannot read as a lawyer on `/mps` and an MdB here.
    // `?? null` for the same deploy-window reason as `profession` above.
    occupation: entry.occupation ?? null,
    // `?? null` for the same deploy-window reason as `profession` above.
    electionMethod: entry.electionMethod ?? null,
    photoUrl: entry.photoUrl,
    // `?? null` for the same deploy-window reason as `profession` above — this
    // field is newer than the deployed `getSeatingWithMPs`, and `MPPhoto` shows
    // initials rather than an uncredited portrait when it is missing.
    photoCredit: entry.photoCredit ?? null,
    seatLabel: entry.seat.seatLabel,
    row: entry.seat.row,
    column: entry.seat.column,
    // Null, not 0, all the way through to the colour and the tooltip: an
    // unscored MP is not an inactive one. See `seatingLevel`.
    totalScore: entry.score?.totalScore ?? null,
    voteParticipationRate: entry.score?.voteParticipationRate ?? null,
    committeeCount: entry.committeeCount,
  }))

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        {/* `min-w-0` here as well as inside the toggle: the wrap container is
            itself a flex item, and one `auto` minimum anywhere in the chain is
            enough to keep the tab strip from shrinking. */}
        <ColorModeToggle value={mode} onChange={setMode} className="min-w-0 flex-1" />
        <p className="text-muted-foreground text-sm tabular-nums">
          {t("seating.seatCount", { count: formatCount(rows.length, locale) })}
        </p>
        {/* Which seats these are — the occupied ones today, or a closed period
            at its fullest — and where the members who left can still be found.
            `generateSeating` seats `sittingMandates` (lib/tenure.ts); this is
            that rule in words (ENG-305). Full width so it wraps under both. */}
        <p className="w-full text-muted-foreground text-xs">
          {t(
            isCurrentPeriod(wahlperiode, current)
              ? "seating.basis.current"
              : "seating.basis.closed",
          )}
        </p>
      </div>

      <SeatingMap seats={rows} mode={mode} wahlperiode={wahlperiode} />

      <SeatingLegend mode={mode} fractionSizes={fractionSizes ?? []} />

      {/* The active mode's structural limit, where it has one. Beside the map
          rather than behind a link, matching how the leaderboards carry theirs:
          each is a case where a colour could be read as a finding the sources do
          not support. */}
      {definition?.caveatKey !== undefined && <CaveatNote>{t(definition.caveatKey)}</CaveatNote>}

      {/* The one page where the historical answer is "no worse than today", and
          saying so is the honest move rather than the reassuring one.
          `SyntheticSeatingNotice` above already says the individual seats are
          invented — a reader who has learnt that, and then switches to WP19,
          would reasonably assume a *closed* chamber is more invented still.
          It is not: §9 records that no machine-readable seating plan exists for
          any period including the current one, so WP19's arc is constructed by
          exactly the same rule from exactly as real a seat count. Shown only on
          a historical period, because on the current one it would restate the
          notice at the top of the page. */}
      {!isCurrentPeriod(wahlperiode, current) && (
        <CaveatNote>{t("period.source.seating.equal")}</CaveatNote>
      )}
    </div>
  )
}
