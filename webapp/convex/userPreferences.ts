import { type ObjectType, v } from "convex/values"
import { isLegacyWeights } from "../lib/scoring"
import type { Doc } from "./_generated/dataModel"
import { type MutationCtx, mutation, query } from "./_generated/server"
import { getUserId, requireUserId } from "./lib/auth"
import { findMandate, photoFields } from "./mps"
import { areaWeights, preferredLocale } from "./schema"

/**
 * A signed-in user's saved weightings, followed MPs and language.
 *
 * The only table a browser writes to, and the only one holding personal data;
 * everything else is public record served by public queries (convex/lib/auth.ts).
 *
 * **`userId` is never an argument.** Every function takes it from the session
 * via `requireUserId`; a `userId` parameter would let any signed-in user read
 * or rewrite anyone else's preferences, and no check inside a handler fixes an
 * API whose shape invites it. Hence no `getPreferencesFor(userId)` — not even
 * internally, an internal function being one `internal` → `api` typo from
 * reachable.
 *
 * Signing in is optional (AGENTS.md), so `getPreferences` returns defaults to
 * an anonymous visitor. The mutations do throw: there is nowhere to save
 * without an account, and discarding a user's choices silently is worse.
 */

const preferencesDoc = v.object({
  customWeights: v.union(v.null(), areaWeights),
  /** The stored weights are the legacy seven-component shape, served as null —
   * so the settings page can say why its saved set no longer applies. */
  legacyWeights: v.boolean(),
  followedMpIds: v.array(v.string()),
  preferredLocale,
})

/** What a signed-in user's row starts with — exactly the stored columns of
 * `userPreferences`, because `ensureRow` spreads it into an insert and Convex
 * rejects a field the table does not declare. `customWeights: null` means "use
 * the defaults" — distinct from a saved set that happens to equal them, which
 * must survive a change to those defaults. */
const STORED_DEFAULTS = {
  customWeights: null,
  followedMpIds: [] as string[],
  preferredLocale: null,
}

/** What an anonymous visitor gets: the stored defaults plus the fields only
 * the query's return shape carries (`legacyWeights` is computed, not stored). */
const DEFAULTS = { ...STORED_DEFAULTS, legacyWeights: false }

/**
 * The document a user's first saved choice inserts. Pulled out of `ensureRow`
 * so convex/userPreferences.test.ts can hold its keys against the table
 * validator: `bun test` has no Convex runtime, and TypeScript's excess-property
 * check does not see through a spread — a computed field leaking in here
 * typechecks and then fails every first save at insert.
 */
export function newRow(userId: string, now: number) {
  return { userId, ...STORED_DEFAULTS, createdAt: now, updatedAt: now }
}

/**
 * The stored weights as the four area weights, or null.
 *
 * A document saved before ENG-368 holds the old seven-component weights, which
 * name no area of the percentile score. It is served as null — "the defaults"
 * — rather than translated: no mapping from per-count conversion factors to
 * area weights is meaningful. The row keeps it until the user saves again,
 * which writes the new shape.
 */
function storedAreaWeights(
  weights: Doc<"userPreferences">["customWeights"],
): ObjectType<(typeof areaWeights)["fields"]> | null {
  if (weights === null || isLegacyWeights(weights) || !("speaking" in weights)) return null
  return {
    speaking: weights.speaking,
    committee: weights.committee,
    initiatives: weights.initiatives,
    voting: weights.voting,
  }
}

function toPreferencesDoc(row: Doc<"userPreferences"> | null) {
  if (!row) return DEFAULTS
  return {
    customWeights: storedAreaWeights(row.customWeights),
    legacyWeights: row.customWeights !== null && isLegacyWeights(row.customWeights),
    followedMpIds: row.followedMpIds,
    preferredLocale: row.preferredLocale,
  }
}

/** The caller's own row, or null. Takes the id rather than reading it, so the
 * mutations below cannot accidentally resolve a different user's row. */
async function ownRow(ctx: MutationCtx, userId: string): Promise<Doc<"userPreferences"> | null> {
  return await ctx.db
    .query("userPreferences")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .unique()
}

/**
 * Loads the caller's row, creating it if this is their first saved choice.
 *
 * Returns the row id so each mutation patches rather than re-reading. A user
 * gets exactly one row, enforced by every writer going through here.
 */
async function ensureRow(ctx: MutationCtx, userId: string): Promise<Doc<"userPreferences">> {
  const existing = await ownRow(ctx, userId)
  if (existing) return existing
  const now = Date.now()
  const id = await ctx.db.insert("userPreferences", newRow(userId, now))
  // Non-null: just inserted. Re-read rather than synthesised so the caller
  // holds the real document, timestamps included.
  return (await ctx.db.get(id))!
}

// --- queries --------------------------------------------------------------

/**
 * The caller's preferences, or the defaults when signed out.
 *
 * Null is not an answer here: a signed-out visitor has defaults, not an error,
 * because every page renders for them. The `userId` is never returned — the
 * caller already knows who they are, and echoing it invites a client to start
 * passing it back.
 */
export const getPreferences = query({
  args: {},
  returns: preferencesDoc,
  handler: async (ctx) => {
    const userId = await getUserId(ctx)
    if (!userId) return DEFAULTS
    const row = await ctx.db
      .query("userPreferences")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .unique()
    return toPreferencesDoc(row)
  },
})

/** Whether the caller follows one MP — the follow button's state. Cheaper than
 * shipping the whole follow list to answer one boolean. */
export const isFollowing = query({
  args: { mpInternalId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const userId = await getUserId(ctx)
    if (!userId) return false
    const row = await ctx.db
      .query("userPreferences")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .unique()
    return row?.followedMpIds.includes(args.mpInternalId) ?? false
  },
})

// --- mutations ------------------------------------------------------------

/**
 * Updates preferences. Omitted fields are left alone; an explicit `null`
 * clears.
 *
 * The distinction matters for `customWeights`: absent means "don't touch my
 * weights", null means "go back to the defaults". A single nullable field could
 * not say both.
 */
export const updatePreferences = mutation({
  args: {
    customWeights: v.optional(v.union(v.null(), areaWeights)),
    preferredLocale: v.optional(preferredLocale),
  },
  returns: preferencesDoc,
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx)
    const row = await ensureRow(ctx, userId)

    // Every weight is validated as finite. A NaN or Infinity reaching a stored
    // weight makes every total it produces NaN, which then sorts unpredictably
    // in the rankings and cannot be repaired by any later write — so it is
    // rejected at the boundary rather than normalised into a number that
    // silently is not the one the user chose.
    if (args.customWeights != null) {
      for (const [component, weight] of Object.entries(args.customWeights)) {
        if (!Number.isFinite(weight) || weight < 0) {
          throw new Error(`Weight for "${component}" must be a finite number ≥ 0, got ${weight}`)
        }
      }
    }

    await ctx.db.patch(row._id, {
      ...(args.customWeights !== undefined ? { customWeights: args.customWeights } : {}),
      ...(args.preferredLocale !== undefined ? { preferredLocale: args.preferredLocale } : {}),
      updatedAt: Date.now(),
    })
    return toPreferencesDoc(await ctx.db.get(row._id))
  },
})

/**
 * The follow list with `mpInternalId` added, or **null** when it is already in
 * it.
 *
 * Null is the load-bearing part: it means "no write needed", which is what
 * makes `followMP` idempotent rather than merely repeatable. Returning the
 * unchanged array instead would work too, but the caller would then have to
 * compare arrays to decide whether to patch — and the version that skips that
 * comparison is the one that stamps `updatedAt` on a no-op.
 *
 * Pure and exported for the same reason `tallyByGroup` is in convex/votes.ts:
 * the rule can be tested without a database, and the rule is the part with the
 * failure modes. `bun test` has no Convex runtime, so a handler-level test is
 * not available here — see convex/userPreferences.test.ts.
 */
export function withFollow(followedMpIds: string[], mpInternalId: string): string[] | null {
  if (followedMpIds.includes(mpInternalId)) return null
  // Appended rather than sorted: this is the storage order, and the one surface
  // that renders the list sorts by name for display (`getFollowedMPs`). Sorting
  // ids here would order by a minted identifier, which is not an order anyone
  // reads them in.
  return [...followedMpIds, mpInternalId]
}

/** The follow list with `mpInternalId` removed, or null when it was not in it.
 * The exact inverse of `withFollow`, including the no-write signal. */
export function withoutFollow(followedMpIds: string[], mpInternalId: string): string[] | null {
  if (!followedMpIds.includes(mpInternalId)) return null
  // `filter`, not `splice` at `indexOf`: a list that somehow held a duplicate
  // — a concurrent double-write, a hand-edited row — must come back with *none*
  // of them, or an unfollow would appear not to have worked.
  return followedMpIds.filter((id) => id !== mpInternalId)
}

/**
 * Follows an MP.
 *
 * Set semantics, not a toggle. Following someone already followed is a no-op
 * that returns the same list — so a double-tap, or an HTTP retry after a
 * dropped response, cannot silently unfollow. `unfollowMP` is the separate,
 * equally idempotent inverse. A single `toggleFollow` would be the shorter API
 * and the wrong one.
 *
 * The client honours that shape rather than working around it:
 * components/follow-button.tsx calls whichever of the two matches the state it
 * is showing, so a stale render can at worst repeat an operation that has
 * already happened.
 */
export const followMP = mutation({
  args: { mpInternalId: v.string() },
  returns: v.array(v.string()),
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx)
    const row = await ensureRow(ctx, userId)
    const followedMpIds = withFollow(row.followedMpIds, args.mpInternalId)
    if (followedMpIds === null) return row.followedMpIds
    await ctx.db.patch(row._id, { followedMpIds, updatedAt: Date.now() })
    return followedMpIds
  },
})

/** Unfollows an MP. Idempotent, for the same reason as `followMP`. */
export const unfollowMP = mutation({
  args: { mpInternalId: v.string() },
  returns: v.array(v.string()),
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx)
    const row = await ownRow(ctx, userId)
    // No row means nothing followed; creating one to record that would be a
    // write on behalf of a user who has chosen nothing.
    if (!row) return []
    const followedMpIds = withoutFollow(row.followedMpIds, args.mpInternalId)
    if (followedMpIds === null) return row.followedMpIds
    await ctx.db.patch(row._id, { followedMpIds, updatedAt: Date.now() })
    return followedMpIds
  },
})

/**
 * The MPs the caller follows, as roster rows for one period.
 *
 * Resolved here rather than in the client because a follow list is
 * `internalId`s and the UI needs names, groups and photos. Bounded by how many
 * MPs one person follows; an MP followed but not sitting in the requested
 * period is skipped rather than rendered as a gap.
 */
export const getFollowedMPs = query({
  args: { wahlperiode: v.number() },
  returns: v.array(
    v.object({
      internalId: v.string(),
      name: v.string(),
      fraktion: v.string(),
      ...photoFields,
    }),
  ),
  handler: async (ctx, args) => {
    const userId = await getUserId(ctx)
    if (!userId) return []
    const row = await ctx.db
      .query("userPreferences")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .unique()
    if (!row) return []

    const followed = []
    for (const internalId of row.followedMpIds) {
      // `findMandate`, not `mpLabel`: an MP followed but not sitting in the
      // requested period is skipped entirely, and `mpLabel`'s job is the
      // opposite — it renders a placeholder so a gap stays visible. Both are
      // right in their own place; the difference is whether the row exists.
      const mp = await findMandate(ctx, internalId, args.wahlperiode)
      if (!mp) continue
      followed.push({
        internalId: mp.internalId,
        name: mp.name,
        fraktion: mp.fraktion,
        // `?? null`: the stored column is optional (convex/schema.ts:202) —
        // the pipeline omits a portrait it did not resolve rather than nulling
        // a stored one — while this query's returns validator is not.
        photoUrl: mp.photoUrl ?? null,
        photoCredit: mp.photoCredit ?? null,
      })
    }
    return followed.sort((a, b) => a.name.localeCompare(b.name, "de"))
  },
})
