/**
 * Which commit this frontend build was compiled from.
 *
 * ## Why
 *
 * Bundestracker deploys by hand: Vercel has no Git link, so a deployment
 * (`dpl_…`) carries no commit, and nothing on the live site said what code it
 * was serving. During the ENG-312 audit, a live deployment could not be traced
 * to a SHA, which meant there was no known-good pair to roll back to. This file
 * resolves the SHA once, at build time, so `next.config.ts` can inline it and
 * `/api/version` and the footer can report it.
 *
 * ## Where the SHA comes from, in order
 *
 *  1. `NEXT_PUBLIC_GIT_SHA`. `scripts/deploy-prod.sh` passes it with
 *     `vercel deploy --build-env`. A CLI deploy uploads the working tree
 *     **without `.git`** (Vercel's default ignore list drops it), so the remote
 *     build cannot ask git. Whoever starts the deploy has to supply the SHA.
 *  2. `VERCEL_GIT_COMMIT_SHA`. Vercel sets this on Git-integrated builds. This
 *     project has no Git link today, but the fallback keeps the stamp working
 *     if one is added.
 *  3. `git rev-parse HEAD`. Covers local builds, CI, and `vercel build`.
 *  4. `"unknown"`. It is reported as-is, never guessed. An unknown SHA in prod
 *     means the deploy bypassed `scripts/deploy-prod.sh`.
 *
 * `dirty` is only knowable in step 3. The deploy script refuses a dirty tree,
 * so for step 1 it is `false` by construction. For step 4 it is `null`
 * ("cannot tell"), not `false`.
 *
 * Pure apart from the injected `git` runner, so the precedence is unit-tested
 * without a repository (lib/build-info.test.ts).
 */

export type BuildInfo = {
  /** Full 40-char commit SHA, or "unknown". */
  sha: string
  /** Uncommitted changes in the tree that was built, or null when unknowable. */
  dirty: boolean | null
  /** ISO-8601 UTC time the build's config was evaluated; null if never stamped. */
  builtAt: string | null
}

export const UNKNOWN_SHA = "unknown"

const SHA_PATTERN = /^[0-9a-f]{40}$/

/** Runs `git <args>` and returns its stdout, or null on any failure. */
export type GitRunner = (args: string[]) => string | null

function normalise(value: string | undefined | null): string | null {
  const trimmed = value?.trim().toLowerCase()
  return trimmed && SHA_PATTERN.test(trimmed) ? trimmed : null
}

export function resolveBuildInfo(
  env: Record<string, string | undefined>,
  git: GitRunner,
  now: Date = new Date(),
): BuildInfo {
  const builtAt = now.toISOString()

  const supplied = normalise(env.NEXT_PUBLIC_GIT_SHA) ?? normalise(env.VERCEL_GIT_COMMIT_SHA)
  if (supplied) return { sha: supplied, dirty: false, builtAt }

  const head = normalise(git(["rev-parse", "HEAD"]))
  if (head) {
    const status = git(["status", "--porcelain", "--untracked-files=no"])
    return { sha: head, dirty: status === null ? null : status.length > 0, builtAt }
  }

  return { sha: UNKNOWN_SHA, dirty: null, builtAt }
}

/** First seven characters for display, or the unknown marker unchanged. */
export function shortSha(sha: string): string {
  return SHA_PATTERN.test(sha) ? sha.slice(0, 7) : sha
}

/**
 * The stamp of the build that is running, as `next.config.ts` inlined it.
 *
 * Each `process.env.NEXT_PUBLIC_*` is written out literally because Next
 * replaces that exact expression at compile time. A dynamic lookup would be
 * empty in the browser bundle. A build that skipped `next.config.ts` (only
 * `bun test` does) reads as unknown.
 */
export function currentBuild(): BuildInfo {
  const dirty = process.env.NEXT_PUBLIC_GIT_DIRTY
  return {
    sha: normalise(process.env.NEXT_PUBLIC_GIT_SHA) ?? UNKNOWN_SHA,
    dirty: dirty === "true" ? true : dirty === "false" ? false : null,
    builtAt: process.env.NEXT_PUBLIC_BUILT_AT || null,
  }
}
