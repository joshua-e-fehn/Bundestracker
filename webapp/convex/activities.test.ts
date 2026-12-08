import { describe, expect, test } from "bun:test"
import { BUNDESRAT_REFERENCE, scoreEvent, scoreGroup } from "../lib/feed-scoring"
import { DEFAULT_WEIGHTS } from "../lib/scoring"
import {
  activityDates,
  bucketForActivity,
  MAX_SIGNER_ROWS,
  refreshSignerCounts,
  SIGNER_READ_BUDGET,
  SIGNER_WRITE_BUDGET,
  signerCountsFor,
  signerGroupChanged,
  signerKeys,
  upsertActivities,
} from "./activities"
import { recordingCtx } from "./lib/readRecorder.testing"
import schema, { activityInput } from "./schema"

/**
 * Bundesrat rows (ENG-366) and the co-signer count (ENG-368's data support).
 *
 * Two properties carry the weight here. A Bundesrat speech must never be
 * counted as Bundestag speaking — DIP files it as `Rede`, which `bucketFor`
 * alone would send straight to `speeches`. And `signerCount` must be the number
 * of distinct MPs on one document of one kind, maintained by Convex, never
 * posted by the pipeline.
 */

type Row = Record<string, unknown> & { _id: string }

/** A fake `MutationCtx`: the read recorder's `db`, plus `patch` and a
 * scheduler that records what it was asked to run. */
function mutationCtx(tables: Record<string, Row[]>) {
  const { ctx, cost } = recordingCtx(tables)
  const patches: Array<{ id: string; fields: Record<string, unknown> }> = []
  const scheduled: unknown[] = []
  const db = ctx.db as unknown as Record<string, unknown>
  db.patch = async (id: string, fields: Record<string, unknown>) => {
    patches.push({ id, fields })
    for (const rows of Object.values(tables)) {
      const row = rows.find((candidate) => candidate._id === id)
      if (row) Object.assign(row, fields)
    }
  }
  const mutation = {
    db,
    scheduler: {
      runAfter: async (_delay: number, _fn: unknown, args: unknown) => {
        scheduled.push(args)
      },
    },
  }
  return { ctx: mutation, cost, patches, scheduled }
}

type RefreshResult = { documents: number; patched: number; remaining: number }
const refresh = (
  refreshSignerCounts as unknown as {
    _handler: (ctx: unknown, args: unknown) => Promise<RefreshResult>
  }
)._handler

function activity(overrides: Partial<Row> & { _id: string }): Row {
  return {
    dipAktivitaetId: overrides._id,
    mpInternalId: "bt-1",
    aktivitaetsart: "Kleine Anfrage",
    vorgangId: null,
    date: "2026-05-01",
    wahlperiode: 21,
    description: null,
    documentNumber: "21/100",
    ...overrides,
  }
}

describe("Bundesrat rows are not Bundestag speaking", () => {
  test("a Bundesrat `Rede` buckets as other, not speeches", () => {
    expect(bucketForActivity({ aktivitaetsart: "Rede", chamber: "BR" })).toBe("other")
    expect(
      bucketForActivity({ aktivitaetsart: "Rede (zu Protokoll gegeben)", chamber: "BR" }),
    ).toBe("other")
  })

  test("an unmarked row is a Bundestag row, bucketed exactly as before", () => {
    // Every row stored before ENG-366 has no `chamber` at all.
    expect(bucketForActivity({ aktivitaetsart: "Rede" })).toBe("speeches")
    expect(bucketForActivity({ aktivitaetsart: "Rede", chamber: "BT" })).toBe("speeches")
    expect(bucketForActivity({ aktivitaetsart: "Kleine Anfrage" })).toBe("questions")
  })

  test("the scorer's read applies the guard", async () => {
    const { ctx } = recordingCtx({
      activities: [
        activity({ _id: "a", aktivitaetsart: "Rede", chamber: "BR" }),
        activity({ _id: "b", aktivitaetsart: "Rede" }),
      ],
    })
    const rows = await activityDates(ctx, "bt-1", 21, "2026-01-01", "2026-12-31")
    expect(rows.map((row) => row.bucket).sort()).toEqual(["other", "speeches"])
  })
})

describe("signer keys", () => {
  test("one key per document and kind, skipping rows with no document", () => {
    const keys = signerKeys([
      { wahlperiode: 21, documentNumber: "21/100", aktivitaetsart: "Kleine Anfrage" },
      { wahlperiode: 21, documentNumber: "21/100", aktivitaetsart: "Kleine Anfrage" },
      { wahlperiode: 21, documentNumber: "21/100", aktivitaetsart: "Berichterstattung" },
      { wahlperiode: 21, documentNumber: null, aktivitaetsart: "Rede" },
      { wahlperiode: 21, aktivitaetsart: "Antrag" },
    ])
    expect(keys).toEqual([
      { wahlperiode: 21, documentNumber: "21/100", aktivitaetsart: "Kleine Anfrage" },
      { wahlperiode: 21, documentNumber: "21/100", aktivitaetsart: "Berichterstattung" },
    ])
  })

  test("counts distinct MPs, not rows, and keeps the chambers apart", () => {
    const counts = signerCountsFor([
      { mpInternalId: "bt-1" },
      { mpInternalId: "bt-1" }, // a re-ingested row with a new DIP id
      { mpInternalId: "bt-2", chamber: "BT" },
      { mpInternalId: "bt-3", chamber: "BR" },
    ])
    expect(counts.get("BT")).toBe(2)
    expect(counts.get("BR")).toBe(1)
  })
})

describe("refreshSignerCounts", () => {
  test("patches every signer of a document with the document's count", async () => {
    const rows = [
      activity({ _id: "a", mpInternalId: "bt-1" }),
      activity({ _id: "b", mpInternalId: "bt-2" }),
      activity({ _id: "c", mpInternalId: "bt-3", signerCount: 3 }),
      // Same document, different kind: a rapporteur is not a co-signer.
      activity({ _id: "d", mpInternalId: "bt-4", aktivitaetsart: "Berichterstattung" }),
    ]
    const { ctx, patches, scheduled, cost } = mutationCtx({ activities: rows })
    const result = await refresh(ctx, {
      keys: [{ wahlperiode: 21, documentNumber: "21/100", aktivitaetsart: "Kleine Anfrage" }],
    })

    expect(result).toEqual({ documents: 1, patched: 2, remaining: 0 })
    expect(patches.map((p) => p.id).sort()).toEqual(["a", "b"])
    expect(rows.find((row) => row._id === "d")?.signerCount).toBeUndefined()
    expect(scheduled).toEqual([])
    // Bounded by all three key fields, so a big Drucksache's other kinds are
    // never read.
    expect(cost.reads[0]?.index).toBe("by_wahlperiode_and_documentNumber_and_aktivitaetsart")
    expect(cost.reads[0]?.eq.map((bound) => bound.field)).toEqual([
      "wahlperiode",
      "documentNumber",
      "aktivitaetsart",
    ])
  })

  test("is idempotent: a second run patches nothing", async () => {
    const rows = [activity({ _id: "a" }), activity({ _id: "b", mpInternalId: "bt-2" })]
    const key = { wahlperiode: 21, documentNumber: "21/100", aktivitaetsart: "Kleine Anfrage" }
    await refresh(mutationCtx({ activities: rows }).ctx, { keys: [key] })
    const second = mutationCtx({ activities: rows })
    const result = await refresh(second.ctx, { keys: [key] })
    expect(result.patched).toBe(0)
  })

  test("hands documents past the read budget to a fresh transaction", async () => {
    // One document big enough to spend the whole budget on its own.
    const big = Array.from({ length: MAX_SIGNER_ROWS }, (_, i) =>
      activity({ _id: `big-${i}`, mpInternalId: `bt-${i}`, documentNumber: "21/1" }),
    )
    const keys = Array.from(
      { length: Math.ceil(SIGNER_READ_BUDGET / MAX_SIGNER_ROWS) + 2 },
      () => ({
        wahlperiode: 21,
        documentNumber: "21/1",
        aktivitaetsart: "Kleine Anfrage",
      }),
    )
    const { ctx, scheduled } = mutationCtx({ activities: big })
    const result = await refresh(ctx, { keys })

    expect(result.remaining).toBeGreaterThan(0)
    expect(result.documents + result.remaining).toBe(keys.length)
    expect(scheduled).toHaveLength(1)
  })

  test("stays inside the write limit when every row read needs a patch", async () => {
    // The first recount after `resync-activities`: no row carries a count yet,
    // so each row read is also a row written. Convex allows 16 000 writes but
    // 32 000 reads — a read budget alone would let a run abort on writes.
    const perDocument = MAX_SIGNER_ROWS
    const documents = Math.ceil(SIGNER_READ_BUDGET / perDocument) + 2
    const rows = Array.from({ length: documents * perDocument }, (_, i) =>
      activity({
        _id: `r-${i}`,
        mpInternalId: `bt-${i % perDocument}`,
        documentNumber: `21/${Math.floor(i / perDocument)}`,
      }),
    )
    const keys = Array.from({ length: documents }, (_, d) => ({
      wahlperiode: 21,
      documentNumber: `21/${d}`,
      aktivitaetsart: "Kleine Anfrage",
    }))
    const { ctx, patches, scheduled } = mutationCtx({ activities: rows })
    const result = await refresh(ctx, { keys })

    expect(patches.length).toBe(result.patched)
    expect(result.patched).toBeLessThanOrEqual(SIGNER_WRITE_BUDGET + MAX_SIGNER_ROWS)
    expect(result.patched).toBeLessThan(16_000)
    expect(result.remaining).toBeGreaterThan(0)
    expect(result.documents + result.remaining).toBe(keys.length)
    expect(scheduled).toEqual([{ keys: keys.slice(result.documents) }])
  })

  test("leaves a container document uncounted rather than claiming co-signers", async () => {
    const rows = Array.from({ length: MAX_SIGNER_ROWS + 1 }, (_, i) =>
      activity({ _id: `q-${i}`, mpInternalId: `bt-${i}`, aktivitaetsart: "Frage" }),
    )
    const { ctx, patches } = mutationCtx({ activities: rows })
    await refresh(ctx, {
      keys: [{ wahlperiode: 21, documentNumber: "21/100", aktivitaetsart: "Frage" }],
    })
    expect(patches).toEqual([])
  })
})

const upsertBatch = (
  upsertActivities as unknown as {
    _handler: (ctx: unknown, args: unknown) => Promise<{ inserted: number; updated: number }>
  }
)._handler

/** The pipeline's payload for a stored row: the row minus what Convex owns. */
function posted(row: Row, overrides: Record<string, unknown>) {
  const { _id, signerCount: _count, ...fields } = row
  return { ...fields, ...overrides }
}

describe("amending an activity's signer group", () => {
  const mps = [
    { _id: "mp-1", internalId: "bt-1", wahlperiode: 21 },
    { _id: "mp-2", internalId: "bt-2", wahlperiode: 21 },
  ]

  test("recounts the previous document as well as the new one", async () => {
    const rows = [
      activity({ _id: "a", mpInternalId: "bt-1", signerCount: 2 }),
      activity({ _id: "b", mpInternalId: "bt-2", signerCount: 2 }),
    ]
    const { ctx, scheduled } = mutationCtx({ activities: rows, mps })
    await upsertBatch(ctx, {
      activities: [posted(rows[1] as Row, { documentNumber: "21/200" })],
    })

    expect(scheduled).toEqual([
      {
        keys: [
          { wahlperiode: 21, documentNumber: "21/200", aktivitaetsart: "Kleine Anfrage" },
          { wahlperiode: 21, documentNumber: "21/100", aktivitaetsart: "Kleine Anfrage" },
        ],
      },
    ])
  })

  test("clears the count on a row that lost its document", async () => {
    const rows = [
      activity({ _id: "a", mpInternalId: "bt-1", signerCount: 2 }),
      activity({ _id: "b", mpInternalId: "bt-2", signerCount: 2 }),
    ]
    const { ctx, scheduled } = mutationCtx({ activities: rows, mps })
    await upsertBatch(ctx, { activities: [posted(rows[1] as Row, { documentNumber: null })] })

    expect(rows[1]?.signerCount).toBeUndefined()
    expect(rows[0]?.signerCount).toBe(2)
    expect(scheduled).toEqual([
      { keys: [{ wahlperiode: 21, documentNumber: "21/100", aktivitaetsart: "Kleine Anfrage" }] },
    ])
  })

  test("an unchanged re-upsert schedules only its own group and keeps its count", async () => {
    const rows = [activity({ _id: "a", mpInternalId: "bt-1", signerCount: 1 })]
    const { ctx, scheduled } = mutationCtx({ activities: rows, mps })
    await upsertBatch(ctx, { activities: [posted(rows[0] as Row, {})] })

    expect(rows[0]?.signerCount).toBe(1)
    expect(scheduled).toEqual([
      { keys: [{ wahlperiode: 21, documentNumber: "21/100", aktivitaetsart: "Kleine Anfrage" }] },
    ])
  })

  test("every grouping field counts as a move; absent chamber is BT", () => {
    const base = posted(activity({ _id: "x" }), {}) as never
    const stored = activity({ _id: "x" }) as never
    expect(signerGroupChanged(stored, base)).toBe(false)
    expect(signerGroupChanged(stored, { ...(base as object), chamber: "BT" } as never)).toBe(false)
    for (const change of [
      { wahlperiode: 20 },
      { documentNumber: "21/101" },
      { aktivitaetsart: "Große Anfrage" },
      { mpInternalId: "bt-9" },
      { chamber: "BR" },
    ]) {
      expect(signerGroupChanged(stored, { ...(base as object), ...change } as never)).toBe(true)
    }
  })
})

describe("schema", () => {
  const fieldsOf = (validator: unknown) =>
    (validator as { fields: Record<string, { isOptional: string }> }).fields

  test("every field added to the populated activities table is optional", () => {
    // A new required field on a populated table fails the production deploy.
    const fields = fieldsOf(schema.tables.activities.validator)
    for (const name of ["chamber", "documentNumber", "signerCount"]) {
      expect(fields[name]?.isOptional).toBe("optional")
    }
  })

  test("the pipeline can post a chamber and a document number, but not a signer count", () => {
    const posted = Object.keys(activityInput)
    expect(posted).toContain("chamber")
    expect(posted).toContain("documentNumber")
    expect(posted).not.toContain("signerCount")
  })
})

describe("scoreEvent — Bundesrat events (ENG-366)", () => {
  test("a Bundesrat `Rede` is unscorable with its own reason, not a speech", () => {
    // DIP calls it `Rede`, the same as a Bundestag speech; only the reference
    // type tells them apart, and the score measures Bundestag work.
    expect(
      scoreEvent({ eventType: "activity", title: "Rede", referenceType: BUNDESRAT_REFERENCE }),
    ).toEqual({ kind: "unscorable", reason: "bundesrat" })
  })

  test("the same title from the Bundestag is unchanged", () => {
    expect(
      scoreEvent({
        eventType: "activity",
        title: "Kleine Anfrage",
        referenceType: "dipAktivitaet",
      }),
    ).toEqual({ kind: "scored", component: "questions", points: DEFAULT_WEIGHTS.questions })
  })

  test("a group of Bundesrat events has no total", () => {
    const score = scoreGroup({
      eventType: "activity",
      title: "Rede",
      referenceType: BUNDESRAT_REFERENCE,
      count: 3,
    })
    expect(score.total).toBeNull()
  })
})
