import { describe, expect, test } from "bun:test"
import type { MutationCtx } from "./_generated/server"
import { recordingCtx } from "./lib/readRecorder.testing"
import { generateSeating } from "./seating"

/**
 * `generateSeating` seats the chamber, not the roster (ENG-305).
 *
 * The arc used to place every mandate row, so WP21 drew 635 seats for a
 * 630-seat Bundestag: a member who left and their successor each got a dot,
 * and the dashboard printed "635 Sitze" beside "630 Abgeordnete". These pin
 * the two halves of the fix — only `sittingMandates` are seated, and a
 * departed member's assignment from an earlier run is removed rather than left
 * to share a `(row, column)` with whoever now holds the seat.
 */

type Row = Record<string, unknown> & { _id: string }
type Handler = (
  ctx: MutationCtx,
  args: { wahlperiode: number },
) => Promise<{
  seated: number
  rows: number
  removed: number
}>
const handler = (generateSeating as unknown as { _handler: Handler })._handler

/** `recordingCtx`'s reads, plus the three writes `generateSeating` makes,
 * applied to the same in-memory tables so a later read sees them. */
function mutationCtx(tables: Record<string, Row[]>) {
  const { ctx } = recordingCtx(tables)
  let next = 0
  const find = (id: string) => {
    for (const rows of Object.values(tables)) {
      const index = rows.findIndex((row) => row._id === id)
      if (index !== -1) return { rows, index }
    }
    throw new Error(`no row ${id}`)
  }
  const db = Object.assign(Object.create(Object.getPrototypeOf(ctx.db)), ctx.db, {
    async insert(table: string, doc: Record<string, unknown>) {
      const _id = `${table}-${next++}`
      tables[table] = tables[table] ?? []
      tables[table].push({ ...doc, _id })
      return _id
    },
    async patch(id: string, fields: Record<string, unknown>) {
      const { rows, index } = find(id)
      rows[index] = { ...rows[index], ...fields }
    },
    async delete(id: string) {
      const { rows, index } = find(id)
      rows.splice(index, 1)
    },
  })
  return { db } as unknown as MutationCtx
}

const member = (id: string, fraktion: string, start: string, end: string | null): Row => ({
  _id: `mp-${id}`,
  internalId: id,
  wahlperiode: 21,
  fraktion,
  nachname: id,
  vorname: id,
  dipPersonId: null,
  datesInOffice: { start, end },
})

describe("generateSeating", () => {
  test("seats who sits today, and drops a departed member's old seat", async () => {
    const tables: Record<string, Row[]> = {
      mps: [
        member("a", "SPD", "2025-03-25", null),
        member("b", "CDU/CSU", "2025-03-25", null),
        // Left mid-period; `c2` took the seat.
        member("c", "BÜNDNIS 90/DIE GRÜNEN", "2025-03-25", "2025-06-30"),
        member("c2", "BÜNDNIS 90/DIE GRÜNEN", "2025-07-01", null),
      ],
      // What a pre-ENG-305 run left behind: a dot for `c`.
      seatingAssignments: [
        {
          _id: "seat-old-c",
          mpInternalId: "c",
          wahlperiode: 21,
          seatLabel: "R1-S1",
          faction: "BÜNDNIS 90/DIE GRÜNEN",
          row: 0,
          column: 0,
          createdAt: 0,
        },
      ],
    }

    const result = await handler(mutationCtx(tables), { wahlperiode: 21 })

    expect(result.seated).toBe(3)
    expect(result.removed).toBe(1)
    const seated = tables.seatingAssignments.map((seat) => seat.mpInternalId).sort()
    expect(seated).toEqual(["a", "b", "c2"])
    // Every seat on its own position — the duplicate `(row, column)` a stale
    // row would have produced is the failure this guards.
    const positions = new Set(tables.seatingAssignments.map((seat) => `${seat.row}-${seat.column}`))
    expect(positions.size).toBe(3)
    // The departed member is still on the roster — only the dot goes.
    expect(tables.mps.some((row) => row.internalId === "c")).toBe(true)
  })

  test("a closed period seats the chamber at its fullest", async () => {
    const closed = (id: string, start: string, end: string): Row => ({
      ...member(id, "SPD", start, end),
      wahlperiode: 20,
    })
    const tables: Record<string, Row[]> = {
      mps: [
        closed("x", "2021-10-26", "2025-03-25"),
        closed("y", "2021-10-26", "2023-06-30"),
        closed("y2", "2023-07-01", "2025-03-25"),
      ],
      seatingAssignments: [],
    }

    const result = await handler(mutationCtx(tables), { wahlperiode: 20 })

    // Two seats, held at the end by `x` and `y2`.
    expect(result.seated).toBe(2)
    expect(tables.seatingAssignments.map((seat) => seat.mpInternalId).sort()).toEqual(["x", "y2"])
  })
})
