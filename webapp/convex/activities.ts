import { type ObjectType, v } from "convex/values"
import { type GovernmentActivity, governmentActivity } from "../lib/government-score"
import { type ActivityBucket, bucketFor, initiativeCredit, isRapporteurship } from "../lib/scoring"
import { internal } from "./_generated/api"
import type { Doc } from "./_generated/dataModel"
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server"
import { assertBatchSize, emptyBatchResult, pageLimit, recordBatch, upsertRow } from "./lib/ingest"
import { requireMandate } from "./mps"
import { activityInput } from "./schema"

/**
 * The per-MP activity backbone, from DIP `/aktivitaet`.
 *
 * The easiest table here to keep correct and the most important to get
 * complete. One record per MP per action carrying `person_id` directly, so
 * unlike votes and speeches it needs no name matching (§3.5), and unlike
 * Drucksache authorship it is not capped at four (§3.4). WP21 holds 80 537.
 *
 * ## ⚠ `aktivitaetsart` is an open string
 *
 * The finding that shapes this module. The spec types it as a bare `string` —
 * no enum, no value list, no catalogue endpoint — and the values named in the
 * research are a few hundred sampled records out of those 80 537 (§3.5).
 *
 * A closed union would reject unknown kinds at the door; a closed mapping in
 * scoring would be worse, accepting them and scoring them at zero. §3.5 puts it
 * directly: *"a silently-dropped value means an entire class of parliamentary
 * activity vanishes from every MP's score with no error"*.
 *
 * So the field is `v.string()`, `bucketFor` routes anything unrecognised to a
 * counted `other`, and `listUnrecognisedActivityKinds` below runs §11.4's
 * census against live data. An unknown kind becomes a question, not a silence.
 */

// --- ingestion ------------------------------------------------------------

type ActivityInput = ObjectType<typeof activityInput>

/** Upserts one activity; also returns the row as it stood before, so a batch
 * can tell when the write moved it out of its previous signer group. */
async function upsertOne(ctx: MutationCtx, input: ActivityInput, now: number) {
  await requireMandate(ctx, input.mpInternalId, input.wahlperiode)
  const existing = await ctx.db
    .query("activities")
    .withIndex("by_dipAktivitaetId", (q) => q.eq("dipAktivitaetId", input.dipAktivitaetId))
    .unique()
  // Copied before the write, so the caller compares against what was stored
  // rather than against whatever the patch left on the object.
  const previous = existing ? { ...existing } : null
  const written = await upsertRow(ctx, "activities", existing, input, now)
  return { ...written, previous }
}

/**
 * Whether an amendment moved a row to a different signer group — the fields a
 * signer count is keyed and split by. An absent `chamber` means `BT`, and an
 * absent `documentNumber` means none, on both sides.
 */
export function signerGroupChanged(
  previous: {
    wahlperiode: number
    documentNumber?: string | null
    aktivitaetsart: string
    mpInternalId: string
    chamber?: "BT" | "BR"
  },
  next: ActivityInput,
): boolean {
  return (
    previous.wahlperiode !== next.wahlperiode ||
    (previous.documentNumber ?? null) !== (next.documentNumber ?? null) ||
    previous.aktivitaetsart !== next.aktivitaetsart ||
    previous.mpInternalId !== next.mpInternalId ||
    (previous.chamber ?? "BT") !== (next.chamber ?? "BT")
  )
}

export const upsertActivity = internalMutation({
  args: activityInput,
  returns: v.object({ id: v.id("activities"), created: v.boolean() }),
  handler: async (ctx, args) => {
    const { id, created } = await upsertOne(ctx, args, Date.now())
    return { id, created }
  },
})

/**
 * The batch form, and the busiest write path in the deployment.
 *
 * A WP21 backfill is 80 537 records — 806 pages from the API at 100 per page
 * (§11.1), and 162 requests here at `MAX_BATCH`. The daily sync is a handful.
 */
export const upsertActivities = internalMutation({
  args: { activities: v.array(v.object(activityInput)) },
  returns: v.object({ inserted: v.number(), updated: v.number() }),
  handler: async (ctx, args) => {
    assertBatchSize(args.activities.length, "activities")
    const now = Date.now()
    const result = emptyBatchResult()
    // Groups an amendment moved a row out of: their remaining signers' counts
    // now include a signature that left, so they are recounted with the new.
    const previousGroups: Doc<"activities">[] = []
    for (const activity of args.activities) {
      const { id, created, previous } = await upsertOne(ctx, activity, now)
      recordBatch(result, created)
      if (previous && signerGroupChanged(previous, activity)) {
        previousGroups.push(previous)
        // A row that lost its document has no group to be recounted in, so
        // its old count would otherwise stay on it for good.
        if (!activity.documentNumber && previous.signerCount !== undefined) {
          await ctx.db.patch(id, { signerCount: undefined })
        }
      }
    }
    const keys = signerKeys([...args.activities, ...previousGroups])
    if (keys.length > 0) {
      await ctx.scheduler.runAfter(0, internal.activities.refreshSignerCounts, { keys })
    }
    return result
  },
})

// --- co-signers -----------------------------------------------------------

/**
 * One document's signatures of one kind in one period — the unit a signer
 * count is recomputed over.
 */
const signerKeyFields = {
  wahlperiode: v.number(),
  documentNumber: v.string(),
  aktivitaetsart: v.string(),
}

export const signerKey = v.object(signerKeyFields)

export type SignerKey = ObjectType<typeof signerKeyFields>

/**
 * Rows a single recount transaction may read before it hands the remaining
 * documents to a fresh one. Half of Convex's 32 000 documents-read limit.
 * Checked *before* each document, and one document reads at most
 * `MAX_SIGNER_ROWS + 1` rows, so a run never reads more than
 * `SIGNER_READ_BUDGET + MAX_SIGNER_ROWS + 1` — still well inside.
 */
export const SIGNER_READ_BUDGET = 16_000

/**
 * Rows a single recount transaction may patch before it hands the remaining
 * documents on. Half of Convex's 16 000 documents-written limit — the tighter
 * of the two, and the one that binds on the first recount after
 * `resync-activities`, when no row has a count yet and every row read is also
 * a row patched. Checked before each document like the read budget, so a run
 * never patches more than `SIGNER_WRITE_BUDGET + MAX_SIGNER_ROWS` rows.
 */
export const SIGNER_WRITE_BUDGET = 8_000

/**
 * Rows read per document before the count is given up as not a co-signature.
 * A weekly `Schriftliche Fragen` Drucksache — the largest legitimate container
 * — carries a few hundred `Frage` rows; no co-signed paper approaches this.
 */
export const MAX_SIGNER_ROWS = 1000

/**
 * The distinct `(period, document, kind)` triples a batch touched.
 *
 * Only rows with a document number: a null or absent one means a
 * Plenarprotokoll (every speaker that day shares it) or a row not yet re-read,
 * and neither has co-signers to count.
 */
export function signerKeys(
  rows: ReadonlyArray<{
    wahlperiode: number
    documentNumber?: string | null
    aktivitaetsart: string
  }>,
): SignerKey[] {
  const seen = new Map<string, SignerKey>()
  for (const row of rows) {
    if (!row.documentNumber) continue
    const key = {
      wahlperiode: row.wahlperiode,
      documentNumber: row.documentNumber,
      aktivitaetsart: row.aktivitaetsart,
    }
    seen.set(JSON.stringify(key), key)
  }
  return [...seen.values()]
}

/**
 * The signer count each row of one document should carry.
 *
 * Distinct MPs, not rows: a re-ingested Aktivität with a changed id is a
 * second row for the same signature (lib/feed-grouping.ts names the case), and
 * counting it would hand every co-signer a smaller share for it. Split by
 * chamber, so a Bundesrat row could never dilute a Bundestag document's count
 * should the two id spaces ever collide.
 */
export function signerCountsFor(
  rows: ReadonlyArray<{ mpInternalId: string; chamber?: "BT" | "BR" }>,
): Map<string, number> {
  const signers = new Map<string, Set<string>>()
  for (const row of rows) {
    const chamber = row.chamber ?? "BT"
    const set = signers.get(chamber) ?? new Set<string>()
    set.add(row.mpInternalId)
    signers.set(chamber, set)
  }
  return new Map([...signers.entries()].map(([chamber, set]) => [chamber, set.size]))
}

/** Recounts one document and patches the rows whose stored count is stale.
 * Returns the rows read and patched, so a caller can stay inside its budget. */
async function recountDocument(
  ctx: MutationCtx,
  key: SignerKey,
): Promise<{ read: number; patched: number }> {
  const rows = await ctx.db
    .query("activities")
    .withIndex("by_wahlperiode_and_documentNumber_and_aktivitaetsart", (q) =>
      q
        .eq("wahlperiode", key.wahlperiode)
        .eq("documentNumber", key.documentNumber)
        .eq("aktivitaetsart", key.aktivitaetsart),
    )
    .take(MAX_SIGNER_ROWS + 1)
  if (rows.length > MAX_SIGNER_ROWS) {
    // No co-signed paper has two thousand signatories; this is a document
    // used as a container for individual records, and a count over it would
    // be a claim about co-signing the source does not make.
    return { read: rows.length, patched: 0 }
  }
  const counts = signerCountsFor(rows)
  let patched = 0
  for (const row of rows) {
    const count = counts.get(row.chamber ?? "BT")
    if (count !== undefined && row.signerCount !== count) {
      await ctx.db.patch(row._id, { signerCount: count })
      patched++
    }
  }
  return { read: rows.length, patched }
}

/**
 * Recomputes `signerCount` for the documents a batch touched.
 *
 * Scheduled by `upsertActivities` rather than run inside it, for two reasons.
 * Cost: the upsert already spends a read and a write per row, and the recount
 * reads every sibling of every touched document — together they could cross
 * the transaction limit on a batch of large documents. Contention: a separate
 * transaction keeps the ingestion write from conflicting with a concurrent
 * recount of the same document.
 *
 * Stops once it has read `SIGNER_READ_BUDGET` rows or patched
 * `SIGNER_WRITE_BUDGET` of them, and reschedules the documents it did not
 * reach, so any number of keys finishes without one transaction growing past
 * either limit. A scheduled mutation that aborts on a limit is not retried, so
 * staying inside both is what makes every key eventually counted. Idempotent: recounting a document twice patches nothing the
 * second time.
 */
export const refreshSignerCounts = internalMutation({
  args: { keys: v.array(signerKey) },
  returns: v.object({ documents: v.number(), patched: v.number(), remaining: v.number() }),
  handler: async (ctx, args) => {
    let read = 0
    let patched = 0
    let done = 0
    for (const key of args.keys) {
      if (read >= SIGNER_READ_BUDGET || patched >= SIGNER_WRITE_BUDGET) break
      const result = await recountDocument(ctx, key)
      read += result.read
      patched += result.patched
      done++
    }
    const rest = args.keys.slice(done)
    if (rest.length > 0) {
      await ctx.scheduler.runAfter(0, internal.activities.refreshSignerCounts, { keys: rest })
    }
    return { documents: done, patched, remaining: rest.length }
  },
})

/**
 * The migration for rows ingested before `signerCount` existed — one page of
 * one period per call, resumable from the returned cursor.
 *
 * Reads a page of the period's activities, collects the documents on it and
 * schedules their recount (`refreshSignerCounts`, which owns the read budget).
 * A document spanning two pages is recounted twice, which is idempotent.
 *
 * Rows with no `documentNumber` are skipped: they gain one when the activity
 * stream is re-read in full (`bundestrack resync-activities`), and that
 * re-read schedules their recount itself. So the order is resync first, then
 * this to `isDone` — which catches any document none of whose rows was posted
 * after the recount shipped.
 */
export const backfillSignerCounts = internalMutation({
  args: {
    wahlperiode: v.number(),
    cursor: v.union(v.null(), v.string()),
    numItems: v.optional(v.number()),
  },
  returns: v.object({ continueCursor: v.string(), isDone: v.boolean(), documents: v.number() }),
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("activities")
      .withIndex("by_wahlperiode_and_date", (q) => q.eq("wahlperiode", args.wahlperiode))
      .paginate({ cursor: args.cursor, numItems: pageLimit(args.numItems, 500) })
    const keys = signerKeys(page.page)
    if (keys.length > 0) {
      await ctx.scheduler.runAfter(0, internal.activities.refreshSignerCounts, { keys })
    }
    return { continueCursor: page.continueCursor, isDone: page.isDone, documents: keys.length }
  },
})

// --- scoring --------------------------------------------------------------

/**
 * `bucketFor`, for a stored activity row — the one call the scorer makes.
 *
 * ⚠ A Bundesrat row is **not** Bundestag work, whatever its kind says. DIP
 * files a minister's Bundesrat speech as `Rede`, which `bucketFor` would send
 * straight to `speeches`; counting it there would credit an office holder with
 * Bundestag speaking for words said in the other chamber. So a `BR` row goes
 * to `other` — counted and visible in the census, scored at nothing — until
 * the "Regierungsarbeit im Parlament" area gives it a home (ENG-369). A
 * minimal guard on purpose: the score redesign belongs to ENG-368. Absent
 * `chamber` means the Bundestag — every row stored before ENG-366.
 */
export function bucketForActivity(row: {
  aktivitaetsart: string
  chamber?: "BT" | "BR"
}): ActivityBucket {
  if (row.chamber === "BR") return "other"
  return bucketFor(row.aktivitaetsart)
}

/**
 * One MP's activities in a window, as (date, score bucket) pairs.
 *
 * The read `activityTallies` does, without the aggregation — so a caller
 * covering several sub-windows of one period can read the period once and count
 * each window in memory, rather than issuing one indexed range per window over
 * rows that overlap almost entirely. `gatherPeriod` in convex/activityScores.ts
 * is that caller, and the reason the scorer no longer reads every source twice
 * per member.
 *
 * The bucketing stays here rather than moving to the caller: `bucketFor` routes
 * an unrecognised `aktivitaetsart` to a counted `other` (see the header note),
 * and a second place deciding which kind of parliamentary work an activity is
 * would be a second place to get that wrong.
 */
export async function activityDates(
  ctx: QueryCtx,
  mpInternalId: string,
  wahlperiode: number,
  from: string,
  to: string,
): Promise<
  Array<{
    date: string
    bucket: string
    credit: number
    rapporteur: boolean
    government: GovernmentActivity | null
  }>
> {
  const rows = await ctx.db
    .query("activities")
    .withIndex("by_mpInternalId_and_wahlperiode_and_date", (q) =>
      q
        .eq("mpInternalId", mpInternalId)
        .eq("wahlperiode", wahlperiode)
        .gte("date", from)
        .lte("date", to),
    )
    .collect()
  // `bucketForActivity`, not `bucketFor`: a Bundesrat row must not count as
  // Bundestag speaking (ENG-366).
  //
  // `credit` and `rapporteur` are the percentile score's two DIP inputs
  // (ENG-368): 1/N initiative credit, and Bundestag rapporteurships. Decided
  // here for the reason the bucket is — one place that reads an activity kind.
  // `government` is the office holders' input (ENG-370): answers, Befragung
  // appearances, Regierungserklärungen and Bundesrat speeches.
  return rows.map((row) => ({
    date: row.date,
    bucket: bucketForActivity(row),
    credit: initiativeCredit(row),
    rapporteur: isRapporteurship(row),
    government: governmentActivity(row),
  }))
}

/** One MP's activities in a window, tallied by score bucket. The `other`
 * bucket is counted rather than discarded — see the header note. */
export async function activityTallies(
  ctx: QueryCtx,
  mpInternalId: string,
  wahlperiode: number,
  from: string,
  to: string,
): Promise<Record<string, number>> {
  const rows = await activityDates(ctx, mpInternalId, wahlperiode, from, to)
  const tallies: Record<string, number> = {}
  for (const row of rows) {
    tallies[row.bucket] = (tallies[row.bucket] ?? 0) + 1
  }
  return tallies
}

// --- census ---------------------------------------------------------------

/**
 * Activity kinds seen in a period, with counts, marking which ones scoring does
 * not recognise.
 *
 * This is §11.4's open question #1 — *"run a full census before finalising the
 * scoring weights, and re-check it each period"* — answerable against ingested
 * data instead of against the API, which is behind a WAF that IP-blocks on
 * concurrency (§2.6).
 *
 * `internalQuery`, not public: it scans a period's activities, which is a
 * maintenance-sized read, and the answer is an input to a decision about
 * scoring rather than something a page renders. `limit` bounds that scan
 * explicitly so this cannot become the one query that trips the read limit as
 * the table grows.
 */
export const listUnrecognisedActivityKinds = internalQuery({
  args: { wahlperiode: v.number(), limit: v.optional(v.number()) },
  returns: v.array(
    v.object({
      aktivitaetsart: v.string(),
      count: v.number(),
      bucket: v.string(),
      recognised: v.boolean(),
    }),
  ),
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("activities")
      .withIndex("by_wahlperiode_and_date", (q) => q.eq("wahlperiode", args.wahlperiode))
      .take(pageLimit(args.limit, 200) * 50)

    const counts = new Map<string, number>()
    for (const row of rows) {
      counts.set(row.aktivitaetsart, (counts.get(row.aktivitaetsart) ?? 0) + 1)
    }
    return [...counts.entries()]
      .map(([aktivitaetsart, count]) => {
        const bucket = bucketFor(aktivitaetsart)
        return { aktivitaetsart, count, bucket, recognised: bucket !== "other" }
      })
      .sort((a, b) => b.count - a.count)
  },
})

// No public queries live in this module. The per-MP feed is served by
// `activityEvents.getActivityCalendar` and the chamber-wide roll-up by
// `activityScores.getRankings`; a per-MP list of raw `activities` rows was
// never wired to a UI and was removed to keep the public surface honest.
