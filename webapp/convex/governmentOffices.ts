import { type ObjectType, v } from "convex/values"
import { internalMutation, type MutationCtx, query } from "./_generated/server"
import { assertBatchSize, emptyBatchResult, recordBatch, upsertRow } from "./lib/ingest"
import { requireMandate } from "./mps"
import { governmentOfficeInput } from "./schema"

/**
 * Government offices and the Bundestag Präsidium, dated per MP (ENG-367).
 *
 * ## Why a table of its own
 *
 * An office holder cannot sit on a standing committee and does not file
 * opposition-style initiatives, so a score that treats them as a backbencher
 * ranks them at the bottom for doing their job (report-government.md §0). The
 * office badge and the "Regierungsarbeit im Parlament" area (ENG-369) both need
 * to know *who held which office when*, to the day — a minister appointed on
 * 29 July is a backbencher for every month before it.
 *
 * ## Where the rows come from
 *
 * The pipeline merges two sources (`government_offices.py`):
 *
 *  - MdB-Stammdaten `Ministerium` and `Präsidium` institutions, which carry
 *    day-level dates but lag reality — the 2026-04-29 dump missed 14 changes,
 *    including the whole 29 July 2026 reshuffle.
 *  - A checked-in, dated, sourced override file, which corrects the dump against
 *    the official cabinet roster and covers WP19/WP20, whose dumps carry no
 *    `Ministerium` entries at all (report-government.md §6.5).
 *
 * The pipeline posts the merged set for a whole period at once; `replace`
 * removes this period's rows the post did not name, so an override that
 * *corrects* a Stammdaten entry (a wrong portfolio, an office that ended)
 * actually replaces the stale row instead of living beside it.
 */

// --- ingestion ------------------------------------------------------------

type OfficeInput = ObjectType<typeof governmentOfficeInput>

/** The natural key: one person can hold two offices in one period (Amthor:
 * PStS BMDS, then Staatsminister BKAmt), but not the same office twice from
 * the same day. */
export function officeKey(office: {
  mpInternalId: string
  kind: string
  ministry: string | null
  startDate: string
}): string {
  return [office.mpInternalId, office.kind, office.ministry ?? "", office.startDate].join("\u0000")
}

async function upsertOne(ctx: MutationCtx, input: OfficeInput, now: number) {
  await requireMandate(ctx, input.mpInternalId, input.wahlperiode)
  const rows = await ctx.db
    .query("governmentOffices")
    .withIndex("by_mpInternalId_and_wahlperiode", (q) =>
      q.eq("mpInternalId", input.mpInternalId).eq("wahlperiode", input.wahlperiode),
    )
    .collect()
  const existing = rows.find((row) => officeKey(row) === officeKey(input)) ?? null
  return await upsertRow(ctx, "governmentOffices", existing, input, now)
}

/**
 * The whole merged office list for one period.
 *
 * Bounded by construction: a period has a few dozen offices (WP21: 1
 * Chancellor, ~17 ministers, ~37 PStS, ~8 Staatsminister, 5 Präsidium), so one
 * request carries all of it and the `replace` sweep reads at most that many
 * rows. `MAX_BATCH` still applies.
 */
export const replaceGovernmentOffices = internalMutation({
  args: {
    wahlperiode: v.number(),
    offices: v.array(v.object(governmentOfficeInput)),
  },
  returns: v.object({ inserted: v.number(), updated: v.number(), removed: v.number() }),
  handler: async (ctx, args) => {
    assertBatchSize(args.offices.length, "government offices")
    for (const office of args.offices) {
      if (office.wahlperiode !== args.wahlperiode) {
        throw new Error(
          `Office for ${office.mpInternalId} is in WP${office.wahlperiode}, ` +
            `but this request replaces WP${args.wahlperiode}`,
        )
      }
    }
    const now = Date.now()
    const result = emptyBatchResult()
    for (const office of args.offices) {
      const { created } = await upsertOne(ctx, office, now)
      recordBatch(result, created)
    }

    // An empty post is refused rather than read as "nobody holds office": a
    // pipeline that failed to build the list must not wipe the table.
    let removed = 0
    if (args.offices.length > 0) {
      const wanted = new Set(args.offices.map(officeKey))
      const stored = await ctx.db
        .query("governmentOffices")
        .withIndex("by_wahlperiode", (q) => q.eq("wahlperiode", args.wahlperiode))
        .collect()
      for (const row of stored) {
        if (!wanted.has(officeKey(row))) {
          await ctx.db.delete(row._id)
          removed++
        }
      }
    }
    return { ...result, removed }
  },
})

// --- read models ----------------------------------------------------------

/** The public row: the input fields, nothing else. `createdAt` is ingestion
 * bookkeeping and stays out, so the validator and the mapping below agree by
 * construction — a field returned but not declared 500s the query. */
export const governmentOfficeDoc = v.object(governmentOfficeInput)

function toOfficeDoc(row: OfficeInput & { createdAt: number }): OfficeInput {
  return {
    mpInternalId: row.mpInternalId,
    wahlperiode: row.wahlperiode,
    kind: row.kind,
    title: row.title,
    ministry: row.ministry,
    startDate: row.startDate,
    endDate: row.endDate,
    source: row.source,
  }
}

/**
 * Offices held in a period — every MP's, or one MP's when `mpInternalId` is
 * given. Sorted by start date, then by MP, so the list reads as a timeline.
 */
export const getGovernmentOffices = query({
  args: { wahlperiode: v.number(), mpInternalId: v.optional(v.string()) },
  returns: v.array(governmentOfficeDoc),
  handler: async (ctx, args) => {
    const { mpInternalId } = args
    const rows =
      mpInternalId === undefined
        ? await ctx.db
            .query("governmentOffices")
            .withIndex("by_wahlperiode", (q) => q.eq("wahlperiode", args.wahlperiode))
            .take(500)
        : await ctx.db
            .query("governmentOffices")
            .withIndex("by_mpInternalId_and_wahlperiode", (q) =>
              q.eq("mpInternalId", mpInternalId).eq("wahlperiode", args.wahlperiode),
            )
            .collect()
    return rows
      .map(toOfficeDoc)
      .sort(
        (a, b) =>
          a.startDate.localeCompare(b.startDate) || a.mpInternalId.localeCompare(b.mpInternalId),
      )
  },
})
