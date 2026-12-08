import { describe, expect, test } from "bun:test"
import { getGovernmentOffices, officeKey } from "./governmentOffices"
import { handlerOf, recordingCtx } from "./lib/readRecorder.testing"
import schema from "./schema"

/**
 * The government-office read model (ENG-367).
 *
 * The failure this guards first is the one convex/mps.test.ts documents: a
 * `returns` validator that omits a returned field 500s the query in
 * production with a bare "Server Error", and neither `tsc` nor `convex
 * deploy` notices. So the declared row is checked against the table schema,
 * and the handler's output against the declared row.
 */

type ExportedValidator = { type?: string; value?: unknown }

function returnsOf(fn: unknown): ExportedValidator {
  const validator = (fn as { exportReturns?: () => string }).exportReturns?.()
  return validator === undefined ? {} : JSON.parse(validator)
}

function argsOf(fn: unknown): ExportedValidator {
  const validator = (fn as { exportArgs?: () => string }).exportArgs?.()
  return validator === undefined ? {} : JSON.parse(validator)
}

const fieldNames = (validator: ExportedValidator) =>
  Object.keys((validator.value ?? {}) as object).sort()

const office = {
  mpInternalId: "bt-11004011",
  wahlperiode: 21,
  kind: "bundesminister",
  title: "Bundesminister",
  ministry: "Bundesministerium für Verkehr",
  startDate: "2026-07-29",
  endDate: null,
  source: "override:2026-12-08",
}

describe("getGovernmentOffices", () => {
  test("takes a period and an optional MP", () => {
    expect(fieldNames(argsOf(getGovernmentOffices))).toEqual(["mpInternalId", "wahlperiode"])
  })

  test("declares every stored field except ingestion bookkeeping", () => {
    const row = returnsOf(getGovernmentOffices).value as ExportedValidator
    const stored = Object.keys(
      (schema.tables.governmentOffices.validator as unknown as { fields: object }).fields,
    )
      .filter((name) => name !== "createdAt")
      .sort()
    expect(fieldNames(row)).toEqual(stored)
  })

  test("returns exactly the declared fields, sorted as a timeline", async () => {
    const { ctx, cost } = recordingCtx({
      governmentOffices: [
        { _id: "1", ...office, createdAt: 1 },
        {
          _id: "2",
          ...office,
          mpInternalId: "bt-11004146",
          startDate: "2025-05-06",
          endDate: "2026-07-29",
          createdAt: 1,
        },
      ],
    })
    const rows = await handlerOf<{ wahlperiode: number }, Array<Record<string, unknown>>>(
      getGovernmentOffices,
    )(ctx, { wahlperiode: 21 })

    expect(rows.map((row) => row.startDate)).toEqual(["2025-05-06", "2026-07-29"])
    const declared = fieldNames(returnsOf(getGovernmentOffices).value as ExportedValidator)
    for (const row of rows) expect(Object.keys(row).sort()).toEqual(declared)
    expect(cost.reads[0]?.index).toBe("by_wahlperiode")
  })

  test("one MP's offices read through the MP index", async () => {
    const { ctx, cost } = recordingCtx({
      governmentOffices: [{ _id: "1", ...office, createdAt: 1 }],
    })
    await handlerOf<{ wahlperiode: number; mpInternalId: string }, unknown[]>(getGovernmentOffices)(
      ctx,
      { wahlperiode: 21, mpInternalId: "bt-11004011" },
    )
    expect(cost.reads[0]?.index).toBe("by_mpInternalId_and_wahlperiode")
  })
})

describe("officeKey", () => {
  test("two offices of one person in one period are two rows", () => {
    // Amthor, WP21: PStS BMDS, then Staatsminister BKAmt from 2026-07-29.
    const pst = { ...office, kind: "parlamentarischer_staatssekretaer", startDate: "2025-05-06" }
    expect(officeKey(pst)).not.toBe(officeKey(office))
  })
})
