import { describe, expect, test } from "bun:test"
import { recordingCtx } from "./lib/readRecorder.testing"
import {
  backfillVoteSheetResultHandler,
  classifyResultPatch,
  hasNoOutcome,
  sheetWriteFields,
  voteSheetsMissingResultHandler,
} from "./votes"

/**
 * ENG-303: ballot outcomes from DIP's `beschlusstenor`.
 *
 * The guarantee these tests hold is the one that makes the feature safe to
 * run every night: **nothing on the write path can blank an outcome that is
 * already stored.** An incremental sync's referral window moves on, so a later
 * run routinely knows less about a ballot than an earlier one did.
 */

const baseArgs = {
  wahlperiode: 21,
  sitzungnr: 113,
  abstimmnr: 1,
  title: "Haushaltsgesetz 2027",
  date: "2026-11-27",
  yesCount: 316,
  noCount: 260,
  abstainCount: 0,
  invalidCount: 0,
  absentCount: 54,
  totalEligible: 630,
  sourceUrl: null,
}

describe("sheetWriteFields: a re-post never blanks a stored outcome", () => {
  test("an omitted result leaves the stored outcome and note untouched", () => {
    const fields = sheetWriteFields({ result: "Annahme der Vorlage" }, baseArgs)
    expect("result" in fields).toBe(false)
    expect("resultNote" in fields).toBe(false)
  })

  test("a blank result — what every pre-ENG-303 runner sends — is treated as omitted", () => {
    const fields = sheetWriteFields({ result: "Annahme der Vorlage" }, { ...baseArgs, result: "" })
    expect("result" in fields).toBe(false)
  })

  test("a new ballot with no outcome is stored with the schema's empty string", () => {
    expect(sheetWriteFields(null, baseArgs).result).toBe("")
  })

  test("a resolved outcome is written with its note, and a null note clears an old one", () => {
    expect(
      sheetWriteFields(
        { result: "" },
        {
          ...baseArgs,
          result: "Ablehnung der Vorlage",
          resultNote: "Annahme der Beschlussempfehlung auf Ablehnung",
        },
      ),
    ).toMatchObject({
      result: "Ablehnung der Vorlage",
      resultNote: "Annahme der Beschlussempfehlung auf Ablehnung",
    })
    expect(
      sheetWriteFields(
        { result: "Ablehnung der Vorlage" },
        { ...baseArgs, result: "Annahme der Vorlage" },
      ),
    ).toMatchObject({ result: "Annahme der Vorlage", resultNote: null })
  })
})

describe("classifyResultPatch: only an empty outcome is filled", () => {
  test("the four outcomes", () => {
    expect(classifyResultPatch(null, "Zustimmung")).toBe("unknown")
    expect(classifyResultPatch({ result: "" }, "Zustimmung")).toBe("patched")
    expect(classifyResultPatch({ result: "  " }, "Zustimmung")).toBe("patched")
    expect(classifyResultPatch({ result: "Zustimmung" }, "Zustimmung")).toBe("unchanged")
    expect(classifyResultPatch({ result: "Ablehnung der Vorlage" }, "Zustimmung")).toBe("conflict")
  })

  test("hasNoOutcome reads absent and blank alike", () => {
    expect(hasNoOutcome({})).toBe(true)
    expect(hasNoOutcome({ result: "" })).toBe(true)
    expect(hasNoOutcome({ result: "Annahme" })).toBe(false)
  })
})

function sheet(
  sitzungnr: number,
  abstimmnr: number,
  result: string,
  dipVorgangId: string | null = null,
) {
  return {
    _id: `sheet-${sitzungnr}-${abstimmnr}`,
    wahlperiode: 21,
    sitzungnr,
    abstimmnr,
    yesCount: 316,
    noCount: 260,
    abstainCount: 0,
    result,
    dipVorgangId,
  }
}

const missingResult = voteSheetsMissingResultHandler as unknown as (
  ctx: unknown,
  args: { wahlperiode: number; cursor?: { sitzungnr: number; abstimmnr: number }; limit?: number },
) => Promise<{
  sheets: { sitzungnr: number; abstimmnr: number; dipVorgangId: string | null }[]
  done: boolean
}>

const backfillResult = backfillVoteSheetResultHandler as unknown as (
  ctx: unknown,
  args: {
    wahlperiode: number
    patches: { sitzungnr: number; abstimmnr: number; result: string; resultNote: string | null }[]
  },
) => Promise<{ patched: number; unchanged: number; conflicts: number; unknown: number }>

describe("voteSheetsMissingResult", () => {
  test("returns only result-less ballots, with their stored procedure", async () => {
    const { ctx } = recordingCtx({
      voteSheets: [
        sheet(113, 1, "", "V1"),
        sheet(113, 2, "Annahme der Vorlage"),
        sheet(113, 3, ""),
      ],
    })

    const page = await missingResult(ctx, { wahlperiode: 21 })

    expect(page.sheets.map((s) => [s.abstimmnr, s.dipVorgangId])).toEqual([
      [1, "V1"],
      [3, null],
    ])
    expect(page.done).toBe(true)
  })
})

describe("backfillVoteSheetResult", () => {
  function withPatchSpy(rows: ReturnType<typeof sheet>[]) {
    const writes: Record<string, unknown>[] = []
    const { ctx } = recordingCtx({ voteSheets: rows })
    ;(ctx as unknown as { db: Record<string, unknown> }).db.patch = async (
      _id: string,
      fields: Record<string, unknown>,
    ) => {
      writes.push(fields)
    }
    return { ctx, writes }
  }

  test("fills an empty result, and a rerun is a no-op", async () => {
    const { ctx, writes } = withPatchSpy([sheet(113, 1, "")])
    const patch = { sitzungnr: 113, abstimmnr: 1, result: "Annahme der Vorlage", resultNote: null }

    expect(await backfillResult(ctx, { wahlperiode: 21, patches: [patch] })).toEqual({
      patched: 1,
      unchanged: 0,
      conflicts: 0,
      unknown: 0,
    })
    expect(writes).toEqual([{ result: "Annahme der Vorlage", resultNote: null }])

    const rerun = withPatchSpy([sheet(113, 1, "Annahme der Vorlage")])
    expect(await backfillResult(rerun.ctx, { wahlperiode: 21, patches: [patch] })).toMatchObject({
      unchanged: 1,
    })
    expect(rerun.writes).toEqual([])
  })

  test("never overwrites a different stored outcome, and never writes a blank one", async () => {
    const { ctx, writes } = withPatchSpy([
      sheet(113, 1, "Ablehnung der Vorlage"),
      sheet(113, 2, ""),
    ])

    const result = await backfillResult(ctx, {
      wahlperiode: 21,
      patches: [
        { sitzungnr: 113, abstimmnr: 1, result: "Annahme der Vorlage", resultNote: null },
        { sitzungnr: 113, abstimmnr: 2, result: "   ", resultNote: null },
      ],
    })

    expect(result).toEqual({ patched: 0, unchanged: 0, conflicts: 1, unknown: 1 })
    expect(writes).toEqual([])
  })
})
