import { describe, expect, test } from "bun:test"
import { segmentKey, staleSegments } from "./speeches"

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
