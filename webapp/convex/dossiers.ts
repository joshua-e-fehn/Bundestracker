import { paginationOptsValidator } from "convex/server"
import { type ObjectType, v } from "convex/values"
import type { Doc } from "./_generated/dataModel"
import { internalMutation, type MutationCtx, query } from "./_generated/server"
import { assertBatchSize, emptyBatchResult, pageLimit, recordBatch, upsertRow } from "./lib/ingest"
import { requireMandate } from "./mps"
import {
  dossierArea,
  dossierEventInput,
  dossierInput,
  dossierRole,
  dossierRoleInput,
} from "./schema"

/**
 * Documented contributions and outcomes (ENG-371) — an **unscored** read model.
 *
 * ## The boundary this file holds
 *
 * Every row here is a fact DIP published: that a named person signed a paper
 * or reported on it, and what then happened to the dossier, on which date. The
 * profile sets the two side by side — "Berichterstattung · Gesetz verkündet" —
 * and claims nothing about cause. A decision does not prove which individual
 * made it happen (report-impact.md §6).
 *
 * So, deliberately and not as an omission to fill in later:
 *
 *  - nothing in `activityScores.ts`, `rankings.ts` or `lib/scoring.ts` reads
 *    these tables, and `dossiers.test.ts` fails if one starts to;
 *  - there is no count, rate, rank or per-group comparison query here, and no
 *    "success" column — only dated events with the tenor DIP published;
 *  - a corporate filing (a Fraktion's or the government's bill with no named
 *    authors — all 25 coalition and all 267 government bills in WP21) has no
 *    role row, and nothing attributes it to an MP. Absent means "no attributable
 *    record in current coverage", never "no contribution".
 *
 * ## Shape
 *
 * `dossiers` is the Vorgang as observed (status is a label DIP overwrites);
 * `dossierEvents` is its dated history; `dossierRoles` is who is named on it.
 * The profile query reads one MP's roles and joins each to its dossier and
 * events — all bounded by the page size.
 */

// --- ingestion ------------------------------------------------------------

async function upsertDossier(
  ctx: MutationCtx,
  input: ObjectType<typeof dossierInput>,
  now: number,
) {
  // No `requireMandate`: a dossier names no MP, so there is no roster
  // precondition. The roles below carry that.
  const existing = await ctx.db
    .query("dossiers")
    .withIndex("by_dipVorgangId", (q) => q.eq("dipVorgangId", input.dipVorgangId))
    .first()
  return await upsertRow(ctx, "dossiers", existing, input, now)
}

async function upsertEvent(
  ctx: MutationCtx,
  input: ObjectType<typeof dossierEventInput>,
  now: number,
) {
  const existing = await ctx.db
    .query("dossierEvents")
    .withIndex("by_dipVorgangId_and_eventKey", (q) =>
      q.eq("dipVorgangId", input.dipVorgangId).eq("eventKey", input.eventKey),
    )
    .first()
  return await upsertRow(ctx, "dossierEvents", existing, input, now)
}

async function upsertRole(
  ctx: MutationCtx,
  input: ObjectType<typeof dossierRoleInput>,
  now: number,
) {
  await requireMandate(ctx, input.mpInternalId, input.wahlperiode)
  const existing = await ctx.db
    .query("dossierRoles")
    .withIndex("by_dipAktivitaetId_and_dipVorgangId", (q) =>
      q.eq("dipAktivitaetId", input.dipAktivitaetId).eq("dipVorgangId", input.dipVorgangId),
    )
    .first()
  return await upsertRow(ctx, "dossierRoles", existing, input, now)
}

const batchResult = v.object({ inserted: v.number(), updated: v.number() })

export const upsertDossiers = internalMutation({
  args: { dossiers: v.array(v.object(dossierInput)) },
  returns: batchResult,
  handler: async (ctx, args) => {
    assertBatchSize(args.dossiers.length, "dossiers")
    const now = Date.now()
    const result = emptyBatchResult()
    for (const dossier of args.dossiers) {
      recordBatch(result, (await upsertDossier(ctx, dossier, now)).created)
    }
    return result
  },
})

export const upsertDossierEvents = internalMutation({
  args: { events: v.array(v.object(dossierEventInput)) },
  returns: batchResult,
  handler: async (ctx, args) => {
    assertBatchSize(args.events.length, "dossier events")
    const now = Date.now()
    const result = emptyBatchResult()
    for (const event of args.events) {
      recordBatch(result, (await upsertEvent(ctx, event, now)).created)
    }
    return result
  },
})

export const upsertDossierRoles = internalMutation({
  args: { roles: v.array(v.object(dossierRoleInput)) },
  returns: batchResult,
  handler: async (ctx, args) => {
    assertBatchSize(args.roles.length, "dossier roles")
    const now = Date.now()
    const result = emptyBatchResult()
    for (const role of args.roles) {
      recordBatch(result, (await upsertRole(ctx, role, now)).created)
    }
    return result
  },
})

// --- the profile query ----------------------------------------------------

/** Roles per page by default, and the most one page may hold. Each role costs
 * one dossier read and one bounded events read, so the ceiling is a read
 * budget per page, not a cap on how far back a reader can go — the cursor
 * reaches every role. */
export const DEFAULT_ENTRIES = 20
export const MAX_ENTRIES = 100

/** Events read per dossier. The busiest WP21 bill in the research sample had
 * 17 Bundestag steps; a dossier past this is shown with its newest steps. */
export const MAX_EVENTS_PER_DOSSIER = 40

/** One stored event, as the query returns it — every stored column, so the
 * `returns` validator cannot fall behind the schema (convex/activityEvents.ts
 * records the outage that rule exists for). */
export const dossierEventDoc = v.object({ ...dossierEventInput, createdAt: v.number() })

const roleEntry = v.object({
  role: dossierRole,
  aktivitaetsart: v.string(),
  date: v.string(),
  documentNumber: v.union(v.null(), v.string()),
  documentType: v.union(v.null(), v.string()),
  sourceUrl: v.union(v.null(), v.string()),
  linksTruncated: v.boolean(),
})

export const documentedEntry = v.object({
  dipVorgangId: v.string(),
  vorgangstyp: v.string(),
  area: dossierArea,
  title: v.string(),
  /** `beratungsstand` as last observed, or null when the dossier itself has not
   * been fetched yet — in which case `events` is empty too and the UI says so. */
  status: v.union(v.null(), v.string()),
  initiative: v.array(v.string()),
  /** Every role this MP holds on the dossier, newest first. */
  roles: v.array(roleEntry),
  /** The dossier's dated steps, oldest first. */
  events: v.array(dossierEventDoc),
})

type RoleRow = Doc<"dossierRoles">

/**
 * Roles → one entry per dossier, newest role first.
 *
 * Exported for the test: an MP can be named twice on one dossier (a motion's
 * signatory who is also its rapporteur), and two cards for one dossier would
 * read as two contributions.
 */
export function groupRoles(rows: RoleRow[]): RoleRow[][] {
  const groups = new Map<string, RoleRow[]>()
  for (const row of rows) {
    const group = groups.get(row.dipVorgangId)
    if (group) group.push(row)
    else groups.set(row.dipVorgangId, [row])
  }
  return [...groups.values()]
}

/** Oldest first; same-day steps in step order (`2. Beratung` before `3.`),
 * which the key's position id carries. */
export function orderEvents<T extends { date: string; eventKey: string }>(events: T[]): T[] {
  return [...events].sort(
    (a, b) => a.date.localeCompare(b.date) || a.eventKey.localeCompare(b.eventKey),
  )
}

/**
 * One MP's documented roles in one period, each with its dossier's outcomes.
 *
 * Public and unauthenticated like every profile read. Paged with a cursor over
 * `(mp, period[, area], date)`, newest first, so "load more" reaches the
 * oldest role however many there are — the most active WP21 members hold well
 * over a hundred. A page is at most `MAX_ENTRIES` roles, and each dossier on
 * it costs one keyed read plus at most `MAX_EVENTS_PER_DOSSIER`.
 *
 * A dossier is grouped within a page; one whose roles straddle a page boundary
 * arrives as two entries, which `mergeEntries` in lib/documented-outcomes.ts
 * joins on the client as the pages accumulate.
 *
 * No total is returned on purpose. A count of an MP's roles would be the first
 * step to a ranking this section exists not to have, and it would be read as a
 * measure of contribution when it measures how often DIP printed a name.
 */
export const getDocumentedOutcomes = query({
  args: {
    mpInternalId: v.string(),
    wahlperiode: v.number(),
    area: v.optional(dossierArea),
    paginationOpts: paginationOptsValidator,
  },
  returns: v.object({
    page: v.array(documentedEntry),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (ctx, args) => {
    // `pageLimit` for the NaN handling, then this query's own, tighter
    // ceiling: each entry costs two further reads. The cursor fields pass
    // through untouched.
    const paginationOpts = {
      ...args.paginationOpts,
      numItems: Math.min(MAX_ENTRIES, pageLimit(args.paginationOpts.numItems, DEFAULT_ENTRIES)),
    }
    const area = args.area
    const result =
      area === undefined
        ? await ctx.db
            .query("dossierRoles")
            .withIndex("by_mpInternalId_and_wahlperiode_and_date", (q) =>
              q.eq("mpInternalId", args.mpInternalId).eq("wahlperiode", args.wahlperiode),
            )
            .order("desc")
            .paginate(paginationOpts)
        : await ctx.db
            .query("dossierRoles")
            .withIndex("by_mpInternalId_and_wahlperiode_and_area_and_date", (q) =>
              q
                .eq("mpInternalId", args.mpInternalId)
                .eq("wahlperiode", args.wahlperiode)
                .eq("area", area),
            )
            .order("desc")
            .paginate(paginationOpts)

    const entries = []
    for (const group of groupRoles(result.page)) {
      const first = group[0]
      const dossier = await ctx.db
        .query("dossiers")
        .withIndex("by_dipVorgangId", (q) => q.eq("dipVorgangId", first.dipVorgangId))
        .first()
      const events = await ctx.db
        .query("dossierEvents")
        .withIndex("by_dipVorgangId_and_eventKey", (q) => q.eq("dipVorgangId", first.dipVorgangId))
        // Descending by key, so an over-long dossier keeps its latest steps:
        // position ids grow with time, and `verkuendung:` sorts after `pos:`,
        // so the promulgation is never the step that falls off.
        .order("desc")
        .take(MAX_EVENTS_PER_DOSSIER)
      entries.push({
        dipVorgangId: first.dipVorgangId,
        vorgangstyp: dossier?.vorgangstyp ?? first.vorgangstyp,
        area: first.area,
        title: dossier?.title ?? first.title,
        status: dossier?.status ?? null,
        initiative: dossier?.initiative ?? [],
        roles: group.map((row) => ({
          role: row.role,
          aktivitaetsart: row.aktivitaetsart,
          date: row.date,
          documentNumber: row.documentNumber,
          documentType: row.documentType,
          sourceUrl: row.sourceUrl,
          linksTruncated: row.linksTruncated,
        })),
        events: orderEvents(events).map(({ _id, _creationTime, ...event }) => event),
      })
    }
    // Only these three: `.paginate()` also returns `splitCursor` and
    // `pageStatus`, which the `returns` validator does not declare and would
    // reject (convex-returns-validator-omission).
    return { page: entries, isDone: result.isDone, continueCursor: result.continueCursor }
  },
})
