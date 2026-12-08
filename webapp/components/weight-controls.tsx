"use client"

import { SCORE_AREA_LABELS } from "@/components/score-breakdown"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Slider } from "@/components/ui/slider"
import { formatNumber } from "@/lib/bundestag"
import type { Locale } from "@/lib/i18n"
import { t } from "@/lib/i18n"
import type { ScoreWeights } from "@/lib/scoring"
import { DEFAULT_WEIGHTS, SCORE_AREAS } from "@/lib/scoring"
import { cn } from "@/lib/utils"

/**
 * Sliders for the four area weights (ENG-368).
 *
 * Controlled: the parent owns the weights, because the same values drive the
 * total and the bars beside these sliders, and two copies of that state would
 * let the number and the bars disagree mid-drag.
 *
 * Every area is a 0–100 percentile, so one shared 0–100 range per slider is
 * honest in a way the old per-unit conversion factors were not: a weight here
 * is a share of the score, and only the ratios matter (the total is a weighted
 * mean). The readout shows each weight as its percentage of the sum.
 */

const RANGE = { min: 0, max: 100, step: 5 }

export function WeightControls({
  weights,
  onChange,
  onReset,
  locale,
  className,
}: {
  weights: ScoreWeights
  onChange: (weights: ScoreWeights) => void
  /** Back to `DEFAULT_WEIGHTS`. Optional: a caller that has no reset affordance
   * of its own gets the button, one that does keeps its own. */
  onReset?: () => void
  locale: Locale
  className?: string
}) {
  const isDefault = SCORE_AREAS.every((area) => weights[area] === DEFAULT_WEIGHTS[area])
  const sum = SCORE_AREAS.reduce((total, area) => total + weights[area], 0)

  return (
    <div className={cn("flex flex-col gap-5", className)}>
      {SCORE_AREAS.map((area) => {
        const id = `weight-${area}`
        const share = sum > 0 ? (weights[area] / sum) * 100 : 0
        return (
          <div key={area} className="flex flex-col gap-2">
            <div className="flex items-baseline justify-between gap-3">
              <Label htmlFor={id} className="text-sm">
                {t(SCORE_AREA_LABELS[area], locale)}
              </Label>
              <span className="text-muted-foreground text-xs tabular-nums">
                {formatNumber(share, locale, 0)} %
              </span>
            </div>
            <Slider
              id={id}
              min={RANGE.min}
              max={RANGE.max}
              step={RANGE.step}
              value={[weights[area]]}
              onValueChange={([next]) => onChange({ ...weights, [area]: next })}
            />
          </div>
        )
      })}

      {onReset ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onReset}
          disabled={isDefault}
          className="self-start"
        >
          {t("weights.resetToDefault", locale)}
        </Button>
      ) : null}
    </div>
  )
}
