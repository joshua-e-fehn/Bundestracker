import { type ObjectType, v } from "convex/values"
// Relative, not "@/lib/...": convex/tsconfig.json defines no path aliases.
import { absenceDuring, absencesByMember } from "../lib/absences"
import type { Doc } from "./_generated/dataModel"
import { internalMutation, type MutationCtx, type QueryCtx, query } from "./_generated/server"
import { assertBatchSize, emptyBatchResult, recordBatch, upsertRow } from "./lib/ingest"
import { requireMandate } from "./mps"
import { mandateAbsenceInput } from "./schema"

/**
 * Documented absences from the mandate, with a reason and a source — see
 * lib/absences.ts for why they are curated and what they do to the score.
 *
 * Shaped after convex/governmentOffices.ts: the pipeline posts the whole
 * reviewed list for one period and `replace` removes what it no longer names,
 * so a corrected or withdrawn entry disappears rather than living beside its
 * replacement.
 */

type AbsenceInput = ObjectType<typeof mandateAbsenceInput>

/** The natural key: one member, one period, one start day. */
export function absenceKey(absence: { mpInternalId: string; startDate: string }): string {
  return [absence.mpInternalId, absence.startDate].join("\u0000")
}

async function upsertOne(ctx: MutationCtx, input: AbsenceInput, now: number) {
  await requireMandate(ctx, input.mpInternalId, input.wahlperiode)
  const rows = await ctx.db
    .query("mandateAbsences")
    .withIndex("by_mpInternalId_and_wahlperiode", (q) =>
      q.eq("mpInternalId", input.mpInternalId).eq("wahlperiode", input.wahlperiode),
    )
    .collect()
  const existing = rows.find((row) => absenceKey(row) === absenceKey(input)) ?? null
  return await upsertRow(ctx, "mandateAbsences", existing, input, now)
}

/**
 * The whole reviewed list for one period. Unlike the office list, an empty
 * post is honoured and clears the period: the file is the only source, so an
 * entry removed from it — a member who returned, a reason withdrawn — must
 * leave the site too.
 */
export const replaceMandateAbsences = internalMutation({
  args: {
    wahlperiode: v.number(),
    absences: v.array(v.object(mandateAbsenceInput)),
  },
  returns: v.object({ inserted: v.number(), updated: v.number(), removed: v.number() }),
  handler: async (ctx, args) => {
    assertBatchSize(args.absences.length, "mandate absences")
    for (const absence of args.absences) {
      if (absence.wahlperiode !== args.wahlperiode) {
        throw new Error(
          `Absence for ${absence.mpInternalId} is in WP${absence.wahlperiode}, ` +
            `but this request replaces WP${args.wahlperiode}`,
        )
      }
      if (!absence.sourceUrl.startsWith("https://")) {
        throw new Error(`Absence for ${absence.mpInternalId} has no https source URL`)
      }
    }
    const now = Date.now()
    const result = emptyBatchResult()
    for (const absence of args.absences) {
      const { created } = await upsertOne(ctx, absence, now)
      recordBatch(result, created)
    }
    const wanted = new Set(args.absences.map(absenceKey))
    const stored = await ctx.db
      .query("mandateAbsences")
      .withIndex("by_wahlperiode", (q) => q.eq("wahlperiode", args.wahlperiode))
      .collect()
    let removed = 0
    for (const row of stored) {
      if (!wanted.has(absenceKey(row))) {
        await ctx.db.delete(row._id)
        removed++
      }
    }
    return { ...result, removed }
  },
})

// --- read models ----------------------------------------------------------

/** The public row: the input fields only, so the validator and the mapping
 * below agree by construction. */
export const mandateAbsenceDoc = v.object(mandateAbsenceInput)

export function toAbsenceDoc(row: Doc<"mandateAbsences">): AbsenceInput {
  return {
    mpInternalId: row.mpInternalId,
    wahlperiode: row.wahlperiode,
    reasonCategory: row.reasonCategory,
    extent: row.extent,
    startDate: row.startDate,
    endDate: row.endDate,
    selfReported: row.selfReported,
    reasonDe: row.reasonDe,
    reasonEn: row.reasonEn,
    sourceUrl: row.sourceUrl,
    sourcePublisher: row.sourcePublisher,
    sourceTitle: row.sourceTitle,
    sourceDate: row.sourceDate,
  }
}

/**
 * A period's absences by member. A handful of rows per period, so one
 * indexed read serves every board.
 */
export async function periodAbsences(
  ctx: QueryCtx,
  wahlperiode: number,
): Promise<Map<string, Doc<"mandateAbsences">[]>> {
  const rows = await ctx.db
    .query("mandateAbsences")
    .withIndex("by_wahlperiode", (q) => q.eq("wahlperiode", wahlperiode))
    .collect()
  return absencesByMember(rows)
}

/** The absence a member has during `window`, as the public row, or null. */
export function absenceIn(
  byMember: Map<string, Doc<"mandateAbsences">[]>,
  mpInternalId: string,
  window: { from: string; to: string },
): AbsenceInput | null {
  const found = absenceDuring(byMember.get(mpInternalId) ?? [], window.from, window.to)
  return found === null ? null : toAbsenceDoc(found)
}

/**
 * Absences in a period — every member's, or one member's when
 * `mpInternalId` is given — oldest first.
 */
export const getMandateAbsences = query({
  args: { wahlperiode: v.number(), mpInternalId: v.optional(v.string()) },
  returns: v.array(mandateAbsenceDoc),
  handler: async (ctx, args) => {
    const { mpInternalId } = args
    const rows =
      mpInternalId === undefined
        ? await ctx.db
            .query("mandateAbsences")
            .withIndex("by_wahlperiode", (q) => q.eq("wahlperiode", args.wahlperiode))
            .take(500)
        : await ctx.db
            .query("mandateAbsences")
            .withIndex("by_mpInternalId_and_wahlperiode", (q) =>
              q.eq("mpInternalId", mpInternalId).eq("wahlperiode", args.wahlperiode),
            )
            .collect()
    return rows
      .map(toAbsenceDoc)
      .sort(
        (a, b) =>
          a.startDate.localeCompare(b.startDate) || a.mpInternalId.localeCompare(b.mpInternalId),
      )
  },
})
