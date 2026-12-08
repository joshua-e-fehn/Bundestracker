import { describe, expect, test } from "bun:test"
import type { Validator } from "convex/values"
import {
  DEFAULT_ENTRIES,
  documentedEntry,
  dossierEventDoc,
  getDocumentedOutcomes,
  groupRoles,
  MAX_ENTRIES,
  orderEvents,
} from "./dossiers"
import { handlerOf, recordingCtx } from "./lib/readRecorder.testing"
import schema from "./schema"

/**
 * Documented contributions and outcomes (ENG-371).
 *
 * Three things are pinned here, each a failure that would ship silently:
 *
 *  1. **The returns validator keeps up with the schema.** A stored column the
 *     validator omits 500s the query with a bare "Server Error", and neither
 *     `tsc` nor `convex deploy` notices — convex/activityEvents.test.ts records
 *     the outage. So the event read model is checked against the table itself.
 *  2. **The read is bounded** by `(mp, period[, area])` and the page size.
 *  3. **Nothing scores it.** The section exists because research found no fair
 *     per-MP impact number; a scoring module that started reading these tables
 *     would quietly build one.
 */

type Row = Record<string, unknown> & { _id: string }

function fieldsOf(validator: unknown): string[] {
  return Object.keys((validator as { fields: Record<string, Validator<unknown>> }).fields).sort()
}

const BECK = "bt-11005205"

function role(id: string, dossier: string, overrides: Partial<Row> = {}): Row {
  return {
    _id: `role-${id}-${dossier}`,
    _creationTime: 0,
    dipAktivitaetId: id,
    dipVorgangId: dossier,
    mpInternalId: BECK,
    wahlperiode: 21,
    role: "rapporteur",
    area: "legislative",
    vorgangstyp: "Gesetzgebung",
    title: "Gesetz für ein steuerliches Investitionssofortprogramm",
    aktivitaetsart: "Berichterstattung",
    date: "2025-06-25",
    documentNumber: "21/629",
    documentType: "Beschlussempfehlung und Bericht",
    sourceUrl: "https://dserver.bundestag.de/btd/21/006/2100629.pdf",
    linksTruncated: false,
    createdAt: 1,
    ...overrides,
  }
}

function event(dossier: string, key: string, overrides: Partial<Row> = {}): Row {
  return {
    _id: `event-${dossier}-${key}`,
    _creationTime: 0,
    dipVorgangId: dossier,
    wahlperiode: 21,
    eventKey: key,
    kind: "decision",
    date: "2025-06-26",
    stage: "3. Beratung",
    tenor: "Annahme in Ausschussfassung",
    outcome: "adoptedAmended",
    note: null,
    documentNumber: "21/14",
    targetDocuments: "21/323, 21/629",
    sourceUrl: "https://dserver.bundestag.de/btp/21/21014.pdf#P.1121",
    gazetteReference: null,
    createdAt: 1,
    ...overrides,
  }
}

const taxBill: Row = {
  _id: "dossier-322244",
  _creationTime: 0,
  dipVorgangId: "322244",
  wahlperiode: 21,
  vorgangstyp: "Gesetzgebung",
  title: "Gesetz für ein steuerliches Investitionssofortprogramm",
  status: "Verkündet",
  initiative: ["Fraktion der CDU/CSU", "Fraktion der SPD"],
  date: "2025-07-11",
  sourceUpdatedAt: "2026-01-09T09:44:27+01:00",
  createdAt: 1,
}

type Result = {
  page: Array<{
    dipVorgangId: string
    status: string | null
    roles: Array<{ role: string }>
    events: Array<Record<string, unknown>>
  }>
  isDone: boolean
  continueCursor: string
}
type PageOpts = { numItems: number; cursor: string | null }
type Args = { mpInternalId: string; wahlperiode: number; area?: string; paginationOpts: PageOpts }
const query = handlerOf<Args, Result>(getDocumentedOutcomes)
/** The handler, on a first page of the default size unless a test says otherwise. */
const run = (
  ctx: Parameters<typeof query>[0],
  args: Omit<Args, "paginationOpts"> & { paginationOpts?: PageOpts },
) => query(ctx, { paginationOpts: { numItems: DEFAULT_ENTRIES, cursor: null }, ...args })

describe("the read models describe every stored column", () => {
  test("an event carries every column of the dossierEvents table", () => {
    const stored = fieldsOf(schema.tables.dossierEvents.validator).filter(
      (field) => !field.startsWith("_"),
    )
    expect(fieldsOf(dossierEventDoc)).toEqual(stored)
  })

  test("the query's rows are the shape the query declares", async () => {
    const { ctx } = recordingCtx({
      dossierRoles: [role("1719664", "322244")],
      dossiers: [taxBill],
      dossierEvents: [event("322244", "pos:671196:decision:21/323, 21/629")],
    })
    const result = await run(ctx, { mpInternalId: BECK, wahlperiode: 21 })
    expect(result.page).toHaveLength(1)
    const declared = fieldsOf(documentedEntry)
    for (const entry of result.page) {
      expect(Object.keys(entry).sort()).toEqual(declared)
      for (const stored of entry.events) {
        expect(Object.keys(stored).sort()).toEqual(fieldsOf(dossierEventDoc))
      }
    }
  })

  test("no column holds a score, a rank or a success flag", () => {
    for (const table of ["dossiers", "dossierEvents", "dossierRoles"] as const) {
      const fields = fieldsOf(schema.tables[table].validator)
      for (const forbidden of ["score", "rank", "success", "points", "weight", "impact"]) {
        expect(fields.filter((field) => field.toLowerCase().includes(forbidden))).toEqual([])
      }
    }
  })
})

describe("getDocumentedOutcomes", () => {
  test("joins a role to its dossier and its dated events, oldest first", async () => {
    const { ctx } = recordingCtx({
      dossierRoles: [role("1719664", "322244")],
      dossiers: [taxBill],
      dossierEvents: [
        event("322244", "verkuendung:BGBl I 2025, 161", {
          kind: "promulgation",
          date: "2025-07-18",
          outcome: null,
          tenor: null,
          gazetteReference: "BGBl I 2025, 161",
        }),
        event("322244", "pos:671195:decision:21/323, 21/629", { stage: "2. Beratung" }),
        event("322244", "pos:671196:decision:21/323, 21/629"),
      ],
    })
    const { page, isDone } = await run(ctx, { mpInternalId: BECK, wahlperiode: 21 })
    expect(isDone).toBe(true)
    const [entry] = page
    expect(entry.status).toBe("Verkündet")
    expect(entry.roles.map((r) => r.role)).toEqual(["rapporteur"])
    expect(entry.events.map((e) => e.kind)).toEqual(["decision", "decision", "promulgation"])
    expect(entry.events.map((e) => e.stage)).toEqual(["2. Beratung", "3. Beratung", "3. Beratung"])
  })

  test("a role whose dossier is not stored yet still renders, with no outcome", async () => {
    const { ctx } = recordingCtx({
      dossierRoles: [
        role("1719664", "322276", { vorgangstyp: "Antrag", title: "Gerechtigkeitslücken" }),
      ],
      dossiers: [],
      dossierEvents: [],
    })
    const { page } = await run(ctx, { mpInternalId: BECK, wahlperiode: 21 })
    expect(page).toHaveLength(1)
    expect(page[0].status).toBeNull()
    expect(page[0].events).toEqual([])
  })

  test("an MP with no named role gets an empty list, not an error", async () => {
    const { ctx } = recordingCtx({ dossierRoles: [], dossiers: [], dossierEvents: [] })
    const { page, isDone } = await run(ctx, { mpInternalId: "bt-nobody", wahlperiode: 21 })
    expect(page).toEqual([])
    expect(isDone).toBe(true)
  })

  test("the role read is bounded by member, period and page", async () => {
    const roles = Array.from({ length: 30 }, (_, i) =>
      role(`a${i}`, `v${i}`, { date: `2026-01-${String(i + 1).padStart(2, "0")}` }),
    )
    const { ctx, cost } = recordingCtx({ dossierRoles: roles, dossiers: [], dossierEvents: [] })
    const { page, isDone } = await run(ctx, { mpInternalId: BECK, wahlperiode: 21 })

    const [roleRead, ...joins] = cost.reads
    expect(roleRead.table).toBe("dossierRoles")
    expect(roleRead.eq.map((b) => b.field)).toEqual(["mpInternalId", "wahlperiode"])
    expect(roleRead.take).toBe(DEFAULT_ENTRIES)
    expect(page).toHaveLength(DEFAULT_ENTRIES)
    expect(isDone).toBe(false)
    // Two keyed reads per dossier, the events one bounded by a take.
    expect(joins).toHaveLength(DEFAULT_ENTRIES * 2)
    for (const read of joins) {
      expect(read.eq.map((b) => b.field)).toEqual(["dipVorgangId"])
      if (read.table === "dossierEvents") expect(read.take).not.toBeNull()
    }
    expect(cost.gets).toBe(0)
  })

  test("the area filter narrows through the index, not after the take", async () => {
    const { ctx, cost } = recordingCtx({
      dossierRoles: [
        role("1", "v1"),
        role("2", "v2", { area: "oversight", role: "signatory", vorgangstyp: "Kleine Anfrage" }),
      ],
      dossiers: [],
      dossierEvents: [],
    })
    const { page } = await run(ctx, { mpInternalId: BECK, wahlperiode: 21, area: "oversight" })
    expect(cost.reads[0].index).toBe("by_mpInternalId_and_wahlperiode_and_area_and_date")
    expect(page.map((e) => e.dipVorgangId)).toEqual(["v2"])
  })

  test("a caller cannot widen the page past the ceiling", async () => {
    const { ctx, cost } = recordingCtx({ dossierRoles: [], dossiers: [], dossierEvents: [] })
    await run(ctx, {
      mpInternalId: BECK,
      wahlperiode: 21,
      paginationOpts: { numItems: 10_000, cursor: null },
    })
    expect(cost.reads[0].take).toBe(MAX_ENTRIES)
  })

  test("the cursor reaches every role past the page ceiling", async () => {
    // The most active WP21 members hold well over MAX_ENTRIES roles (185 Kleine
    // Anfragen for one). A ceiling on a growing `limit` used to strand them:
    // "load more" stayed offered and returned the same hundred rows.
    const total = MAX_ENTRIES * 2 + 5
    const roles = Array.from({ length: total }, (_, i) => role(`a${i}`, `v${i}`))
    const tables = { dossierRoles: roles, dossiers: [], dossierEvents: [] }
    const seen: string[] = []
    let cursor: string | null = null
    for (let step = 0; step < 10; step++) {
      const { ctx } = recordingCtx(tables)
      const result = await run(ctx, {
        mpInternalId: BECK,
        wahlperiode: 21,
        paginationOpts: { numItems: 10_000, cursor },
      })
      seen.push(...result.page.map((e) => e.dipVorgangId))
      if (result.isDone) break
      cursor = result.continueCursor
    }
    expect(seen).toHaveLength(total)
    expect(new Set(seen).size).toBe(total)
  })

  test("returns no total — a count would be the first step to a ranking", () => {
    const returns = JSON.parse(
      (getDocumentedOutcomes as unknown as { exportReturns: () => string }).exportReturns(),
    ) as { value: Record<string, unknown> }
    expect(Object.keys(returns.value).sort()).toEqual(["continueCursor", "isDone", "page"])
  })
})

describe("helpers", () => {
  test("two roles on one dossier are one entry", () => {
    const groups = groupRoles([
      role("a", "v1") as never,
      role("b", "v1", { role: "signatory" }) as never,
      role("c", "v2") as never,
    ])
    expect(groups.map((g) => g.length)).toEqual([2, 1])
  })

  test("same-day steps keep reading order", () => {
    const ordered = orderEvents([
      { date: "2025-06-26", eventKey: "pos:2" },
      { date: "2025-06-25", eventKey: "pos:9" },
      { date: "2025-06-26", eventKey: "pos:1" },
    ])
    expect(ordered.map((e) => e.eventKey)).toEqual(["pos:9", "pos:1", "pos:2"])
  })
})

describe("the boundary: nothing scores or ranks this", () => {
  test("no scoring or ranking module reads the dossier tables", async () => {
    // `Bun.file` rather than `node:fs`, as convex/userPreferences.test.ts
    // explains: this directory is bundled for the Convex runtime.
    for (const path of [
      "./activityScores.ts",
      "./rankings.ts",
      "./scoreSweep.ts",
      "./stats.ts",
      "../lib/scoring.ts",
      "../lib/ranking.ts",
    ]) {
      const source = await Bun.file(new URL(path, import.meta.url)).text()
      expect(source).not.toMatch(/dossier(s|Events|Roles)\b/)
    }
  })
})
