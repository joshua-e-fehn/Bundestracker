"use client"

import { useQuery } from "convex/react"
import Link from "next/link"
import { DissentBadge } from "@/components/dissent-badge"
import { MandateBadge } from "@/components/mandate-badge"
import { MPPhoto } from "@/components/mp-photo"
import { PartyBadge } from "@/components/party-badge"
import { useLocale } from "@/components/providers/locale-provider"
import { useMPHref } from "@/components/providers/period-provider"
import { OfficeBadge } from "@/components/score-breakdown"
import { Card } from "@/components/ui/card"
import { api } from "@/convex/_generated/api"
import { formatScore, initials } from "@/lib/format"
import { HEATMAP_RAMP } from "@/lib/heatmap"
import type { OfficeMark } from "@/lib/scoring"
import { cn } from "@/lib/utils"

/**
 * One MP, as a card: portrait, name, Fraktion, activity score, recent activity.
 *
 * The shared unit of every list on the site — the rankings, a Fraktion's roster,
 * a follow list — so it takes the fields those lists already have joined onto
 * their rows (`getRankings` and `getChamberFeed` both denormalise name, fraktion
 * and photoUrl for exactly this reason) rather than fetching the MP itself.
 *
 * The heatmap is the exception and is opt-in: it needs its own query per card,
 * which is fine for the five cards on the home page and would not be for a
 * 630-row roster. See `showHeatmap`.
 */

/**
 * The mini heatmap's shape.
 *
 * Wide and short, like GitHub's contribution graph read at a glance: rows of
 * consecutive days rather than the calendar-accurate 7×12. A card strip is not
 * a calendar — it has no weekday axis, no month labels and no tooltips (the
 * profile page's `ActivityHeatmap` is the one that is all three), so the 7-row
 * grid was paying a calendar's aspect ratio for none of a calendar's meaning.
 * At 7 rows the strip came out 94 px wide and 54 px tall, a near-square block
 * that read as a texture; at 3 it is a band, which is the shape the eye already
 * knows how to scan left-to-right as time.
 *
 * ## Why it shrank again
 *
 * 4 rows of 21 at `size-2` with 3 px gaps measured 94 × 41 px. That fitted a
 * full-width card and stopped fitting when the home page put two boards in one
 * row (app/page.tsx): the strip, the name, the group badge and a fixed-width
 * score column together overflowed a half-width card, and the strip is the
 * piece that loses — it is the only one whose job survives being smaller.
 *
 * 3 rows of 28 at `size-1.5` with 2 px gaps is 55 × 14 px: 40 % narrower and a
 * third the height, still legible as a band. `HEATMAP_DAYS` stays 84 — twelve
 * weeks is still the window, and 84 divides evenly by 3 as it did by 4 — so
 * the same indexed range is read and only the wrapping changes. Nothing about
 * the query moves.
 */
const HEATMAP_DAYS = 84

const HEATMAP_ROWS = 3

const HEATMAP_COLUMNS = HEATMAP_DAYS / HEATMAP_ROWS

function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10)
}

/**
 * The heatmap window, ending today.
 *
 * Computed from the clock, so it moves with the reader rather than with the last
 * deploy. Anchored to UTC because every date in the schema is a UTC calendar day
 * (convex/schema.ts) — mixing a local "today" with UTC rows would drop or double
 * the edge day depending on the reader's timezone.
 */
function heatmapWindow(): { from: string; to: string } {
  const today = new Date()
  const to = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()))
  const from = new Date(to)
  from.setUTCDate(from.getUTCDate() - (HEATMAP_DAYS - 1))
  return { from: isoDay(from), to: isoDay(to) }
}

/**
 * A day's activity count as one of five intensities.
 *
 * Absolute thresholds rather than `heatmapLevel`'s scale over the window's
 * maximum, which is the one thing this strip does differently from the
 * profile's graph: a single MP with an exceptional day would otherwise flatten
 * everyone else's cells to the lowest step, and a *card* is read beside other
 * cards, where the profile's graph is read alone.
 *
 * The colours are `HEATMAP_RAMP`, shared with that graph rather than restated
 * here. Only the bucketing differs; the palette must not, because the two grids
 * show the same events for the same MP and a reader moves between them by
 * clicking the card. They did drift once — the graph was painting itself in
 * `--primary` while this used the ramp — which is why the ramp now has one home
 * in lib/heatmap.ts.
 */
function intensityClass(count: number): string {
  if (count <= 0) return HEATMAP_RAMP[0]
  if (count === 1) return HEATMAP_RAMP[1]
  if (count <= 3) return HEATMAP_RAMP[2]
  if (count <= 6) return HEATMAP_RAMP[3]
  return HEATMAP_RAMP[4]
}

function ActivityHeatmap({ mpInternalId }: { mpInternalId: string }) {
  const { from, to } = heatmapWindow()
  const days = useQuery(api.activityEvents.getActivityCalendar, { mpInternalId, from, to })

  // The query returns only days that *have* events, so the strip is built from
  // the window and filled from the response — otherwise a quiet fortnight would
  // shorten the strip instead of showing as empty cells.
  const counts = new Map((days ?? []).map((day) => [day.date, day.count]))
  const start = new Date(`${from}T00:00:00Z`)

  const cells = Array.from({ length: HEATMAP_DAYS }, (_, index) => {
    const date = new Date(start)
    date.setUTCDate(date.getUTCDate() + index)
    const iso = isoDay(date)
    return { iso, count: counts.get(iso) ?? 0 }
  })

  return (
    <div
      // `grid-flow-row`, not `-col`: with three rows the columns are no longer
      // weeks, so filling downward would scatter consecutive days across the
      // strip. Filling across makes each row a run of 28 consecutive days and
      // time read left to right, which is the only ordering a stripped-down
      // band can claim.
      className="grid grid-flow-row gap-[2px]"
      style={{
        gridTemplateRows: `repeat(${HEATMAP_ROWS}, minmax(0, 1fr))`,
        gridTemplateColumns: `repeat(${HEATMAP_COLUMNS}, minmax(0, 1fr))`,
      }}
      // One label for the strip rather than 84 individually announced cells:
      // the detail belongs on the profile page's full graph, not in a card.
      aria-hidden={days === undefined ? true : undefined}
    >
      {cells.map((cell) => (
        <span
          key={cell.iso}
          title={`${cell.iso}: ${cell.count}`}
          className={cn(
            "size-1.5 rounded-[1px] transition-colors",
            // Undefined means the query has not resolved. Rendering every cell
            // at zero would claim a quiet quarter before knowing.
            days === undefined ? "bg-muted/50" : intensityClass(cell.count),
          )}
        />
      ))}
    </div>
  )
}

export function MPCard({
  mpInternalId,
  name,
  fraktion,
  photoUrl,
  photoCredit,
  totalScore,
  dissent,
  electionMethod,
  rank,
  office,
  showHeatmap = false,
  className,
}: {
  mpInternalId: string
  name: string
  fraktion: string | null | undefined
  photoUrl: string | null | undefined
  /** Whose photograph it is. Shown with the portrait or the portrait is not
   * shown — the licence condition, enforced in components/mp-photo.tsx. */
  photoCredit?: string | null
  totalScore?: number
  /**
   * This MP's period-wide dissent, where the list already has it.
   *
   * A **prop, not a query**, unlike the heatmap below — and the difference is
   * the roster. The heatmap is opt-in precisely because it costs a query per
   * card, which is fine for five and not for 630; a badge that did the same
   * would put that cost on every list on the site, including the ones the
   * heatmap is switched off for. `getRankings` joins it per row instead, beside
   * the `mpLabel` lookup it already does.
   *
   * Undefined means "this list does not carry the figure", which renders the
   * same as "below the threshold" — nothing. That is the right collapse here:
   * the absence of a badge is the unremarkable case either way, and no list
   * should imply a member is *not* a dissenter by omitting data it never
   * fetched. See `isNotableDissenter`, which draws the same line for null.
   */
  dissent?: { dissents: number; ballotsCast: number } | null
  /**
   * How this MP won their seat, where the list already has it.
   *
   * A **prop for the same reason `dissent` is one**: `getRankings` joins
   * `electionMethod` onto each row beside the name it already denormalises, so
   * badging it costs a list nothing. A query per card would put the heatmap's
   * cost on every roster on the site.
   *
   * Undefined means "this list does not carry the field" and renders as
   * nothing, which is also what an unrecognised or absent value renders as —
   * see `mandateType`. That collapse is safe here in a way it would not be for
   * a *count*: a missing badge asserts nothing, where a missing number would be
   * read as a zero.
   */
  electionMethod?: string | null
  /** Position in a ranked list, if this card is in one. */
  rank?: number
  /** Government office or Präsidium seat during the period (ENG-369), where
   * the list carries it — badged, never on a least-active board. */
  office?: OfficeMark
  /** Fetches this MP's recent activity. One query per card — fine for a handful,
   * not for a roster. */
  showHeatmap?: boolean
  className?: string
}) {
  const { t, locale } = useLocale()
  // Carries the page's Wahlperiode into the profile link — see
  // components/providers/period-provider.tsx. On a page that is not
  // period-scoped this is the bare path it always was.
  const mpHref = useMPHref()

  return (
    <Card
      size="sm"
      className={cn(
        "group relative gap-0 p-3 transition-colors hover:border-border hover:bg-accent/40",
        className,
      )}
    >
      {/* One row, four aligned slots: rank, identity, activity, score.
          The heatmap used to sit on a second line, centred — which left the
          name hard left, the score hard right and the strip floating between
          them under both, so nothing lined up with anything. Inline and
          right-aligned next to the score, the three read as columns down a
          list of cards. Below `sm` it is hidden rather than wrapped: a 21-cell
          row does not survive a phone's width, and the name and score are what
          a narrow card is for. */}
      <div className="flex items-center gap-3">
        {rank === undefined ? null : (
          <span className="w-5 shrink-0 text-center font-medium text-muted-foreground text-sm tabular-nums">
            {rank}
          </span>
        )}

        {/* Through `MPPhoto` rather than a bare Avatar, so this card cannot
            render a portrait without its credit — the licence condition, and a
            rule worth having in one place rather than in each of the five
            surfaces that show a face. */}
        <MPPhoto name={name} photoUrl={photoUrl} credit={photoCredit} className="size-10" />

        <div className="grid min-w-0 flex-1 gap-1">
          {/* The whole card is the hit target — the link is stretched over it
              rather than wrapping it, so the card keeps its grid and the
              heatmap's own titles stay reachable. */}
          <Link
            href={mpHref(mpInternalId)}
            className="truncate font-medium text-sm outline-none after:absolute after:inset-0 after:rounded-[inherit] focus-visible:after:ring-3 focus-visible:after:ring-ring/50"
          >
            {name}
          </Link>
          {/* On the group badge's line rather than the name's, and `compact` so
              it is a dot rather than a word. The name row is the one part of
              this card that can give — it is the `min-w-0 flex-1` slot every
              other column takes its width from, and at the home page's
              half-width board it has 126 px. A worded badge there would take a
              third of it and truncate the name, which is the failure
              components/home-sitzungswoche/index.tsx documents at length. The
              badge row already carries a short `PartyBadge` and has the room.

              `shrink-0` because a flex child's `min-width` is `auto`: without
              it the badge would compress to nothing beside a long group name
              instead of pushing it. */}
          <div className="flex min-w-0 items-center gap-1.5">
            <PartyBadge fraktion={fraktion} className="w-fit" />
            {/* `compact`, and for the reason the comment above gives about the
                dissent badge: this row's width is what the name borrows from,
                and at the home page's half-width board it has 126 px.
                "Direktmandat" spelled out would take all of it. The letter
                keeps the word in the tooltip and the accessible name.

                After the dissent badge rather than before: dissent is the rarer
                mark and the more newsworthy one, so it stays adjacent to the
                group badge it qualifies. The mandate type is on every card. */}
            <DissentBadge tally={dissent} locale={locale} compact className="shrink-0" />
            <MandateBadge
              electionMethod={electionMethod}
              locale={locale}
              compact
              className="shrink-0"
            />
            <OfficeBadge office={office ?? null} locale={locale} />
          </div>
        </div>

        {showHeatmap ? (
          // `@container`-free and deliberately so: the breakpoint that matters
          // is the *card's* width, not the viewport's, and these cards now
          // appear at two widths on one page — full-width in a list, half-width
          // in the home page's two-column board row (app/page.tsx). `md` is
          // where the half-width column clears the strip's 55 px plus a name
          // worth reading; below it the name and the score are what a narrow
          // card is for.
          <div className="hidden shrink-0 md:block">
            <ActivityHeatmap mpInternalId={mpInternalId} />
          </div>
        ) : null}

        {totalScore === undefined ? null : (
          // A fixed width, so the scores form a column down the list instead of
          // each card's number sitting wherever its own digit count puts it.
          // `w-14` rather than `w-20`: `formatScore` gives at most five
          // characters ("441,5"), so that is all the column needs once the
          // label below it is gone — see the next comment.
          //
          // The label *was* here and is now the `title`. In a half-width card
          // "Aktivitätswert" is wider than the number it labels, so the column
          // either grew to fit a word or clipped it — it clipped, and every
          // card on the home page read "Aktivitätswer". Naming the metric is
          // the *section heading's* job ("Nach Aktivitätswert in der laufenden
          // Wahlperiode"), so repeating it under all ten numbers was buying a
          // layout problem with a word nobody needed twice. The `title` keeps
          // it reachable on hover; an `sr-only` span keeps it announced.
          //
          // That span, rather than the `aria-label` this carried until now.
          // `aria-label` on a bare `div` names nothing: the element has no role
          // to hang a name on, so assistive tech drops the attribute and the
          // number was read out bare — the exact outcome the label was added to
          // prevent, and the one thing the comment above claimed it fixed.
          // Biome names it (`a11y/useAriaPropsSupportedByRole`). Giving the div
          // a role to make the attribute legal would be solving it backwards;
          // `sr-only` text is what the rest of the codebase does when a visual
          // label is dropped but the meaning has to survive — see
          // `party-coalition-card.tsx:223` and `inquiry-quorum.tsx:648`.
          <div className="w-14 shrink-0 text-right" title={t("mp.activityScore")}>
            <div className="font-semibold text-base tabular-nums">
              <span className="sr-only">{`${t("mp.activityScore")}: `}</span>
              {formatScore(totalScore, locale)}
            </div>
          </div>
        )}
      </div>
    </Card>
  )
}
