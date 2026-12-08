"use client"

import { useQuery } from "convex/react"
import { useMemo, useState } from "react"
import { CaveatNote } from "@/components/caveat-note"
import { useLocale } from "@/components/providers/locale-provider"
import { usePeriod } from "@/components/providers/period-provider"
import {
  ANY,
  EMPTY_FILTERS,
  type RankingFilterState,
  RankingsFilters,
} from "@/components/rankings-filters"
import { RankingsTable, type RankingTableRow } from "@/components/rankings-table"
import { SourceCoverageNote } from "@/components/source-coverage-note"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { api } from "@/convex/_generated/api"
import { boardById, DEFAULT_BOARD_ID, LEADERBOARDS } from "@/lib/leaderboards"
import {
  type AgeGroup,
  isAgeGroup,
  isRankingMetric,
  previousMonth,
  type RankingMetric,
  type SortDirection,
} from "@/lib/taxonomy"
import { useOverflowEdges } from "@/lib/use-overflow-edges"

/**
 * The rankings page: nine boards, four filters, one table.
 *
 * ## The three query shapes
 *
 * `LEADERBOARDS` says which of `getMetricRankings`, `getRisingRankings` and
 * `getCrossPartyRankings` answers each board. All three are called on every
 * render and two of the three are skipped — `useQuery`'s `"skip"` sentinel, so
 * a skipped query costs nothing and opens no subscription. That is the shape
 * React's rules of hooks require: a query cannot be called conditionally, so the
 * condition moves into the argument.
 *
 * ## Paging comes after ranking
 *
 * `offset`/`limit`, not a cursor. The rank *is* the offset — page 2 of "most
 * speeches" is ranks 51…100 — and a cursor would make that the one thing the
 * API could not express. convex/rankings.ts ranks the whole period and slices,
 * which is why the ranks on page 2 continue page 1's rather than restarting.
 */

const PAGE_SIZE = 50

export function Rankings({ wahlperiode }: { wahlperiode: number }) {
  const { t } = useLocale()
  // The sitting period, for the coverage notes below — see the note there.
  const { current } = usePeriod()
  const [boardId, setBoardId] = useState(DEFAULT_BOARD_ID)
  const [filters, setFilters] = useState<RankingFilterState>(EMPTY_FILTERS)
  const [page, setPage] = useState(0)
  const [sort, setSort] = useState<{ field: string; direction: SortDirection } | null>(null)

  const board = boardById(boardId) ?? LEADERBOARDS[0]
  const options = useQuery(api.rankings.getRankingFilterOptions, { wahlperiode })
  // Which edges of the tab strip still have boards beyond them — see the note
  // on the strip below, and the `scroll-strip` utility in app/globals.css.
  const tabStrip = useOverflowEdges<HTMLDivElement>()

  /**
   * The month the boards read.
   *
   * The rising board cannot use the period total — there is no month before
   * "the whole Wahlperiode" — so when no month is chosen it falls back to the
   * newest one with scores. `options.months` is sorted newest first by the
   * query, so `[0]` is that month.
   */
  const selectedMonth = filters.month === ANY ? null : filters.month
  const risingMonth = selectedMonth ?? options?.months[0] ?? null
  const risingPrevious = risingMonth === null ? null : previousMonth(risingMonth)

  const shared = {
    wahlperiode,
    fraktion: filters.fraktion === ANY ? undefined : filters.fraktion,
    state: filters.state === ANY ? undefined : filters.state,
    ageGroup:
      filters.ageGroup !== ANY && isAgeGroup(filters.ageGroup)
        ? (filters.ageGroup as AgeGroup)
        : undefined,
    limit: PAGE_SIZE,
    offset: page * PAGE_SIZE,
  }

  /**
   * Which column the metric boards rank by.
   *
   * The board's own metric until the reader sorts, then whatever they picked —
   * but only if it is a real metric. A sort on a derived column (`change`,
   * `dissents`) belongs to a board that is not a metric board, and passing one
   * here would be rejected by the argument validator; falling back to the
   * board's metric keeps a stale sort from breaking the query.
   */
  const activeMetric: RankingMetric =
    sort !== null && isRankingMetric(sort.field) ? sort.field : (board.metric ?? "totalScore")

  const metricResult = useQuery(
    api.rankings.getMetricRankings,
    board.kind === "metric"
      ? {
          ...shared,
          month: selectedMonth,
          metric: activeMetric,
          direction: sort?.direction ?? "desc",
        }
      : "skip",
  )

  const risingResult = useQuery(
    api.rankings.getRisingRankings,
    board.kind === "rising" && risingMonth !== null && risingPrevious !== null
      ? { ...shared, month: risingMonth, previousMonth: risingPrevious }
      : "skip",
  )

  const crossPartyResult = useQuery(
    api.rankings.getCrossPartyRankings,
    board.kind === "crossParty" ? shared : "skip",
  )

  const normalisedResult = useQuery(
    api.rankings.getNormalisedRankings,
    board.kind === "normalised"
      ? // The direction is the reader's, unlike the other derived boards: this
        // one is sortable, and its ascending read ("least activity per month in
        // office") is the fair version of the home page's bottom board rather
        // than a mere reversal.
        { ...shared, month: selectedMonth, direction: sort?.direction ?? "desc" }
      : "skip",
  )

  const result =
    board.kind === "metric"
      ? metricResult
      : board.kind === "rising"
        ? risingResult
        : board.kind === "crossParty"
          ? crossPartyResult
          : normalisedResult

  /**
   * Every change to the query resets to page 1.
   *
   * A page number is an offset into a *particular* ordering, so carrying page 5
   * across a filter change asks for ranks 201–250 of a board that may now hold
   * 40 rows — an empty page indistinguishable from no data.
   *
   * Done in the setters rather than in an effect. An effect would fire *after*
   * the render that already used the stale offset, so the reader would see one
   * frame of the empty page before it corrected itself; and its dependency
   * would have to be the `filters` object, whose identity changes on every
   * keystroke-free re-render too. Resetting where the change happens makes the
   * new page and the new filter land in the same render.
   */
  function applyFilters(next: RankingFilterState) {
    setFilters(next)
    setPage(0)
  }

  /**
   * Sorting is only meaningful where the board ranks by a column the reader can
   * change; the two derived boards define their own order.
   *
   * The normalised board is sortable despite being derived, and only in one
   * sense: its `direction` flips. Its ranked column is fixed — there is one
   * quotient — so the reader is choosing which end of it to read rather than
   * which field to rank on, which is why the query takes no `metric`.
   */
  function handleSort(field: string) {
    if (board.kind !== "metric" && board.kind !== "normalised") return
    setSort((current) =>
      current?.field === field
        ? { field, direction: current.direction === "desc" ? "asc" : "desc" }
        : // First click on a new column sorts descending: on a leaderboard the
          // interesting end is the top, and ascending is the second press.
          { field, direction: "desc" },
    )
    setPage(0)
  }

  // A board switch abandons a sort belonging to the previous board's columns.
  function handleBoardChange(next: string) {
    setBoardId(next)
    setSort(null)
    setPage(0)
  }

  const rows = (result?.rows ?? []) as RankingTableRow[]
  const total = result?.total ?? 0
  // Only the two sortable boards read ascending, so only they can withhold.
  const withheld =
    board.kind === "metric"
      ? (metricResult?.withheld ?? 0)
      : board.kind === "normalised"
        ? (normalisedResult?.withheld ?? 0)
        : 0
  // Every board compares the same population, so every result carries the
  // count of members it leaves out for having left — see `rankedMandates`.
  const departed = result?.departed ?? 0
  // Boards ranking by the activity score leave out members below its exposure
  // floor (ENG-368) — a rate over a fortnight in office is mostly noise.
  const lowExposure = result !== undefined && "lowExposure" in result ? result.lowExposure : 0
  // ...and members whose score is not computed yet (`hasComputedScore`). The
  // rising board folds them into `notComparable` instead.
  const uncomputed = result !== undefined && "uncomputed" in result ? result.uncomputed : 0
  // ...and members with a documented absence (lib/absences.ts), whose reason
  // is on their profile rather than at the bottom of a board.
  const documentedAbsence =
    result !== undefined && "documentedAbsence" in result ? result.documentedAbsence : 0
  // The rising board differences only months both on the percentile scale.
  const notComparable = risingResult?.notComparable ?? 0
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const sortField =
    sort?.field ??
    (board.kind === "metric"
      ? (board.metric ?? null)
      : // The normalised board has one ranked column and it is always the
        // quotient, so the sort indicator points at it from the first render
        // rather than only after a click.
        board.kind === "normalised"
        ? "scorePerMonth"
        : null)

  const risingUnavailable =
    board.kind === "rising" && (risingMonth === null || risingPrevious === null)

  const boardTabs = useMemo(
    () =>
      LEADERBOARDS.map((entry) => ({
        id: entry.id,
        label: t(entry.labelKey),
      })),
    [t],
  )

  return (
    <div className="flex flex-col gap-6">
      {/* The interpretive caveat that governs the whole page. Above the tabs,
          the same placement `votes.namedOnlyNotice` and `parties.meansNotice`
          take on their pages — a reader who takes the top rows for a merit
          ranking has been misled by us, so it is said before the first name is
          read. The per-board `board.caveatKey` below still applies where a
          board carries its own structural limit; this one qualifies the whole
          shape of the surface. */}
      <CaveatNote>{t("rankings.readingNotice")}</CaveatNote>

      {/* `min-w-0` is what makes the scrolling below actually work — the same
          fix `ColorModeToggle` documents for the seating page's five tabs,
          applied to the nine here, which are far wider. `Tabs` is a flex
          container, so its child's `min-width` is `auto`: the list refused to
          shrink past the nine labels' combined 1 516 px and the scroll
          container therefore never became narrow enough to scroll. It pushed
          the page instead — /rankings rendered 883 px wide inside a 768 px
          viewport, and the whole document scrolled sideways, header and all.
          The affordance was written for exactly this case and was unreachable.

          `shrink-0` on the triggers for the other half of it: `TabsTrigger`
          carries `flex-1`, which lets a tab shrink below its label and puts
          nine ellipsised stubs in a row instead of a scrollable strip.

          `scroll-strip` replaces the bare `overflow-x-auto` that was here. That
          scrolled correctly and *looked* broken: a native horizontal scrollbar
          under a row of tabs is the same control the page shows when a layout
          has overflowed, and on Windows it is an opaque band that pushes the
          tabs up and moves the active underline. The strip hides the bar,
          snaps to whole tabs, and fades whichever edge still has boards beyond
          it — so "there is more" is said by the fade rather than by a scrollbar.

          Nothing is lost with the bar: the strip still scrolls by wheel,
          trackpad and touch, and `Tabs` is a Radix roving-tabindex, so arrow
          keys move between boards and the browser scrolls the focused one into
          view. See the utility in app/globals.css. */}
      <Tabs value={boardId} onValueChange={handleBoardChange} className="min-w-0">
        <TabsList
          ref={tabStrip.ref}
          data-overflow={tabStrip.dataOverflow}
          className="scroll-strip w-full max-w-full justify-start"
        >
          {boardTabs.map((tab) => (
            <TabsTrigger
              key={tab.id}
              value={tab.id}
              className="scroll-strip-item shrink-0 whitespace-nowrap"
            >
              {tab.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      <div className="flex flex-col gap-1">
        <h2 className="font-semibold text-lg">{t(board.labelKey)}</h2>
        <p className="text-muted-foreground text-sm">{t(board.descriptionKey)}</p>
      </div>

      <RankingsFilters
        options={options}
        filters={filters}
        onChange={applyFilters}
        // The rising board compares two months, so "whole electoral period" is
        // not an option it can honour — offering it would mean silently
        // substituting a month the reader did not pick.
        allowWholePeriod={board.kind !== "rising"}
      />

      {board.caveatKey !== undefined && <CaveatNote>{t(board.caveatKey)}</CaveatNote>}

      {/* Which of the score's components this period could not measure.
          `docs/historical-coverage.md` states the consequence in as many words:
          *the UI must not rank an MP from WP15 against one from WP21 as though
          the same measurements stood behind both.* This page is the one that
          would, so this is where the sentence has to be. Three notes rather
          than one because they have three boundaries — WP19 needs the committee
          note and not the speech note — and all three render nothing on the
          current period. */}
      <SourceCoverageNote source="committees" wahlperiode={wahlperiode} current={current} />
      <SourceCoverageNote source="speeches" wahlperiode={wahlperiode} current={current} />
      <SourceCoverageNote source="votes" wahlperiode={wahlperiode} current={current} />

      {board.kind === "crossParty" && crossPartyResult !== undefined && (
        // What this board's number is *of*. Stated because a dissent count over
        // an unnamed set of ballots is a number with no meaning — and the two
        // scopes `getCrossPartyRankings` offers are very different sets, so
        // which one produced these rows has to be said rather than assumed.
        //
        // The period scope reports no `ballotsExamined` (it examined all of
        // them, which is not a window), so this reads `scope` rather than
        // printing a count that would be 0.
        <p className="text-muted-foreground text-xs">
          {crossPartyResult.scope === "period"
            ? t("rankings.crossPartyPeriod")
            : t("rankings.crossPartyWindow", { count: crossPartyResult.ballotsExamined })}
        </p>
      )}

      {board.reportsUnrankable === true &&
      normalisedResult !== undefined &&
      normalisedResult.unrankable > 0 ? (
        // Who is *not* on this board. Every other board holds every member the
        // filters admit, so only this one can be short — a member with no
        // recorded mandate span, or with less than a month in office, has no
        // rate rather than a rate of zero (see `normalisedScore`). Saying so is
        // the same duty `crossPartyPeriod` discharges above: a board that
        // quietly holds 610 of 630 members reads as the whole chamber.
        <p className="text-muted-foreground text-xs">
          {t("rankings.normalisedUnrankable", { count: normalisedResult.unrankable })}
        </p>
      ) : null}

      {withheld > 0 ? (
        // Who an ascending read leaves out, and why. The bottom of a board is
        // read as "least active", so it names only members with the full data
        // basis (`hasFullDataBasis` in lib/tenure.ts) — and, like
        // `normalisedUnrankable` above, a board that is short says so.
        <p className="text-muted-foreground text-xs">
          {t("rankings.bottomWithheld", { count: withheld })}
        </p>
      ) : null}

      {departed > 0 ? (
        // Who no board of a running period holds: members who left it. Said
        // for the same reason as the two notes above — 630 rows of a 635-row
        // roster read as the whole roster unless the page says otherwise.
        <p className="text-muted-foreground text-xs">
          {t("rankings.departedExcluded", { count: departed })}
        </p>
      ) : null}

      {lowExposure > 0 ? (
        <p className="text-muted-foreground text-xs">
          {t("rankings.lowExposureExcluded", { count: lowExposure })}
        </p>
      ) : null}

      {uncomputed > 0 ? (
        <p className="text-muted-foreground text-xs">
          {t("rankings.uncomputedExcluded", { count: uncomputed })}
        </p>
      ) : null}

      {documentedAbsence > 0 ? (
        <p className="text-muted-foreground text-xs">
          {t("rankings.documentedAbsenceExcluded", { count: documentedAbsence })}
        </p>
      ) : null}

      {board.kind === "rising" && notComparable > 0 ? (
        <p className="text-muted-foreground text-xs">
          {t("rankings.risingNotComparable", { count: notComparable })}
        </p>
      ) : null}

      {risingUnavailable ? (
        <p className="rounded-lg border border-border border-dashed p-8 text-center text-muted-foreground text-sm">
          {t("rankings.noPreviousMonth")}
        </p>
      ) : result === undefined ? (
        <output className="flex flex-col gap-2" aria-live="polite">
          <span className="sr-only">{t("common.loading")}</span>
          {Array.from({ length: 8 }, (_, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: placeholder rows have no identity
            <Skeleton key={index} className="h-11 w-full rounded-md" />
          ))}
        </output>
      ) : rows.length === 0 ? (
        <p className="rounded-lg border border-border border-dashed p-8 text-center text-muted-foreground text-sm">
          {t("rankings.empty")}
        </p>
      ) : (
        <>
          <div className="overflow-x-auto rounded-lg border border-border">
            <RankingsTable
              rows={rows}
              columns={board.columns}
              sortField={sortField}
              sortDirection={sort?.direction ?? "desc"}
              onSort={handleSort}
            />
          </div>

          <div className="flex items-center justify-between gap-4">
            <p className="text-muted-foreground text-xs">
              {t("common.showingCount", {
                shown: `${page * PAGE_SIZE + 1}–${page * PAGE_SIZE + rows.length}`,
                total,
              })}
            </p>
            {pages > 1 && (
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={page === 0}
                  onClick={() => setPage((current) => Math.max(0, current - 1))}
                >
                  {t("common.previous")}
                </Button>
                <span className="text-muted-foreground text-xs tabular-nums">
                  {t("common.page", { page: page + 1, pages })}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={page >= pages - 1}
                  onClick={() => setPage((current) => Math.min(pages - 1, current + 1))}
                >
                  {t("common.next")}
                </Button>
              </div>
            )}
          </div>
        </>
      )}

      <p className="text-muted-foreground text-xs leading-relaxed">
        {t("rankings.scoreExplainer")}
      </p>
    </div>
  )
}
