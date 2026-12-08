import { describe, expect, test } from "bun:test"
import type { Validator } from "convex/values"
import schema, { speechInput } from "./schema"
import { segmentKey, speechDoc, staleSegments } from "./speeches"

/**
 * The delete half of re-ingesting an amended protocol (ENG-310).
 *
 * The Bundestag revises protocols after publication. Re-upserting the new
 * parse is idempotent on `(wahlperiode, sitzungnr, mpInternalId, speechIndex)`,
 * but an upsert cannot remove a segment the revision dropped — so the rows the
 * new parse no longer produces are pruned, and those are what is pinned here.
 */
describe("staleSegments", () => {
  const rows = [
    { mpInternalId: "bt-1", speechIndex: 0 },
    { mpInternalId: "bt-2", speechIndex: 1 },
    { mpInternalId: "bt-1", speechIndex: 2 },
  ]

  test("an unchanged parse prunes nothing", () => {
    const keep = rows.map((r) => segmentKey(r.mpInternalId, r.speechIndex))
    expect(staleSegments(rows, keep)).toEqual([])
  })

  test("a segment the revision dropped is stale", () => {
    const keep = [segmentKey("bt-1", 0), segmentKey("bt-2", 1)]
    expect(staleSegments(rows, keep)).toEqual([{ mpInternalId: "bt-1", speechIndex: 2 }])
  })

  test("a renumbering that re-attributes an index prunes the old owner's row", () => {
    // The revision moved index 1 from bt-2 to bt-3: bt-3's row is upserted
    // fresh, and bt-2's would otherwise keep counting its words.
    const keep = [segmentKey("bt-1", 0), segmentKey("bt-3", 1), segmentKey("bt-1", 2)]
    expect(staleSegments(rows, keep)).toEqual([{ mpInternalId: "bt-2", speechIndex: 1 }])
  })

  test("a null speechIndex is its own key, not index 0", () => {
    expect(segmentKey("bt-1", null)).not.toBe(segmentKey("bt-1", 0))
    const withNull = [{ mpInternalId: "bt-1", speechIndex: null }]
    expect(staleSegments(withNull, [segmentKey("bt-1", 0)])).toEqual(withNull)
  })
})

/**
 * ENG-362 / ENG-364: two columns added to a populated table.
 *
 * Both must be optional — the rows already in production lack them, and a
 * required column on a populated table fails the whole deploy, which neither
 * `tsc` nor these tests would otherwise notice. And both must reach the read
 * validator, or `getSpeechesByMP` and `getSpeechesBySitting` 500 on the first
 * re-ingested row (the `activityEvents.test.ts` outage, for this table).
 */
describe("the speech segment tags", () => {
  // Convex surfaces neither `.fields` nor `.isOptional` in its public types,
  // hence the casts (same helper shape as convex/mps.test.ts).
  type Field = { isOptional?: string }
  const fieldsOf = (validator: unknown): Record<string, Field> =>
    ((validator as { fields?: Record<string, Validator<unknown>> }).fields ??
      validator) as unknown as Record<string, Field>

  test("zuProtokoll and segmentKind are optional on the write shape", () => {
    const fields = fieldsOf(speechInput)
    expect(fields.zuProtokoll?.isOptional).toBe("optional")
    expect(fields.segmentKind?.isOptional).toBe("optional")
  })

  test("segmentKind accepts both question-time formats", () => {
    // Fragestunde turns sit outside `<rede>` and Regierungsbefragung turns
    // inside it. The pipeline sends both, and an unknown literal would reject
    // the whole batch.
    const members = (speechInput.segmentKind as unknown as { members: { value: string }[] }).members
    expect(members.map((m) => m.value).sort()).toEqual([
      "fragestunde",
      "other",
      "rede",
      "regierungsbefragung",
    ])
  })

  test("the pre-existing speech columns keep their validators", () => {
    // Narrowing any of these would reject rows already stored.
    for (const field of ["mpInternalId", "protocolDate", "wahlperiode", "sitzungnr"]) {
      expect(fieldsOf(speechInput)[field]?.isOptional).toBe("required")
    }
  })

  test("the read validator declares every stored field", () => {
    const stored = Object.keys(fieldsOf(schema.tables.speeches.validator))
    const declared = new Set(Object.keys(fieldsOf(speechDoc)))
    expect(stored).toContain("segmentKind")
    expect(stored.filter((field) => !declared.has(field))).toEqual([])
  })
})
