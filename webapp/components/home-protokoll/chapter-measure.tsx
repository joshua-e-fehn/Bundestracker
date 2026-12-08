"use client"

import { motion } from "framer-motion"
import { useLocale } from "@/components/providers/locale-provider"
import { SCORE_AREA_LABELS } from "@/components/score-breakdown"
import { formatNumber } from "@/lib/bundestag"
import { formatScore } from "@/lib/format"
import { CHAPTERS } from "@/lib/protokoll"
import { DEFAULT_WEIGHTS, reweight, SCORE_AREAS, type ScoreArea } from "@/lib/scoring"
import { REVEAL_OFFSET, REVEAL_TRANSITION, useReveal } from "./use-reveal"

/**
 * Chapter 3 — the four score areas, arriving one at a time, collapsing into
 * one number.
 *
 * The scoring methodology *is* Bundestracker's claim to legitimacy — "no
 * subjective scoring, every metric backed by Bundestag records" (AGENTS.md) —
 * so it is shown on the home page rather than only on a profile.
 *
 * ## The numbers are computed, not written
 *
 * The weights come from `DEFAULT_WEIGHTS` and the total from `reweight`, both
 * in lib/scoring.ts — the same functions a signed-in reader's slider runs. A
 * worked example with hand-typed arithmetic would be another implementation
 * of the formula, and it would go stale the first time a weight moved.
 *
 * The *percentiles* are illustrative and say so (`protokoll.chapter3Example`):
 * a plausible member's period, not anyone's.
 *
 * ## The stagger
 *
 * Four rows, 0.09 s apart, arriving as the reader reaches the block — a reveal
 * rather than a scroll binding, so no sibling's data can desynchronise it.
 */

/** The illustrative period: an unremarkable back-bench member, so no row
 * dominates and the reader's attention lands on the weights. */
const EXAMPLE_PERCENTILES: Record<ScoreArea, number> = {
  speaking: 58,
  committee: 47,
  initiatives: 62,
  voting: 71,
}

export function ChapterMeasure() {
  const { t, locale } = useLocale()
  const { ref, revealed } = useReveal<HTMLDivElement>()

  const areas = SCORE_AREAS.map((area) => ({
    area,
    weight: DEFAULT_WEIGHTS[area],
    percentile: EXAMPLE_PERCENTILES[area],
  }))
  const totalScore = reweight(areas, DEFAULT_WEIGHTS)
  const weightSum = SCORE_AREAS.reduce((sum, area) => sum + DEFAULT_WEIGHTS[area], 0)

  return (
    <div ref={ref} className="grid gap-8">
      <p className="text-muted-foreground text-sm">{t("protokoll.chapter3Example")}</p>

      <ol className="grid gap-4">
        {areas.map((row, index) => (
          <motion.li
            key={row.area}
            className="grid gap-1.5"
            initial={{ opacity: 0, y: REVEAL_OFFSET }}
            animate={revealed ? { opacity: 1, y: 0 } : { opacity: 0, y: REVEAL_OFFSET }}
            // The stagger: `revealed` flips once and each row delays off its
            // own index, so the four arrive in order without four observers.
            transition={{ ...REVEAL_TRANSITION, delay: revealed ? index * 0.09 : 0 }}
          >
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <span className="font-medium">{t(SCORE_AREA_LABELS[row.area])}</span>
              {/* Percentile and weight, both printed: the chapter's claim is
                  that the number can be taken apart. */}
              <span className="text-muted-foreground text-sm tabular-nums">
                {t("score.areaPercentile", { value: formatNumber(row.percentile, locale) })} ·{" "}
                {t("score.areaWeight", {
                  value: formatNumber((row.weight / weightSum) * 100, locale),
                })}
              </span>
            </div>
            {/* A plain div rather than `<Progress>`: an illustration carries no
                value a screen reader needs that the text above does not. */}
            <div aria-hidden className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <motion.div
                className="h-full rounded-full bg-gold-brand"
                initial={{ scaleX: 0 }}
                animate={{ scaleX: revealed ? row.percentile / 100 : 0 }}
                style={{ transformOrigin: "left" }}
                transition={{
                  ...REVEAL_TRANSITION,
                  duration: 0.7,
                  delay: revealed ? index * 0.09 + 0.1 : 0,
                }}
              />
            </div>
          </motion.li>
        ))}
      </ol>

      {/* The collapse: four rows become one number. Arrives after all four,
          which is what makes it read as a *consequence* of them rather than as
          an eighth row. */}
      <motion.div
        className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2 border-gold/25 border-t pt-6"
        initial={{ opacity: 0, y: REVEAL_OFFSET }}
        animate={revealed ? { opacity: 1, y: 0 } : { opacity: 0, y: REVEAL_OFFSET }}
        transition={{
          ...REVEAL_TRANSITION,
          delay: revealed ? SCORE_AREAS.length * 0.09 + 0.15 : 0,
        }}
      >
        <div className="grid gap-1">
          <span className="font-medium text-sm">{t("score.total")}</span>
          <span className="max-w-md text-muted-foreground text-sm leading-relaxed">
            {t("protokoll.chapter3Collapse")}
          </span>
        </div>
        <span className="font-semibold text-5xl tabular-nums">
          {formatScore(totalScore, locale)}
        </span>
      </motion.div>

      {/* What the score cannot see, as part of the argument. §7's requirement
          #5 — a story that omits the limitations of its own measure would be a
          worse dashboard *and* a worse story. Set as prose at body size rather
          than in the site's standard `CaveatNote` box, because here it is the
          chapter's conclusion rather than a footnote to it. */}
      <motion.p
        className="max-w-2xl border-border border-l-2 pl-4 text-muted-foreground text-sm leading-relaxed"
        initial={{ opacity: 0 }}
        animate={{ opacity: revealed ? 1 : 0 }}
        transition={{
          ...REVEAL_TRANSITION,
          delay: revealed ? SCORE_AREAS.length * 0.09 + 0.3 : 0,
        }}
      >
        {t("protokoll.chapter3Limits")}
      </motion.p>
    </div>
  )
}

export const MEASURE_CHAPTER = CHAPTERS[2]
