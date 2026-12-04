/**
 * The commit this Convex deployment's functions were pushed from.
 *
 * ⚠ Committed as a placeholder. `scripts/deploy-prod.sh` overwrites it for the
 * duration of `convex deploy` and restores it with `git checkout` straight
 * after, so the stamp is bundled into the push that it describes. Pushing code
 * and recording its version happen in one step and cannot drift apart.
 *
 * `CONVEX_RELEASE_SHA` as a deployment env var was the alternative, and the
 * worse one. It is set by a separate call, so a failed push leaves it naming
 * code that never shipped, and a `bunx convex deploy` run by hand leaves the
 * previous value in place. With this file, a hand deploy reports `"unknown"`,
 * which is accurate.
 *
 * The second dot in the name matters. Convex skips multi-dot files as function
 * entry points (convex/dist/cjs/bundler/index.js), and
 * `scripts/check-codegen.ts` mirrors that. So this is bundled only through
 * `convex/meta.ts`'s import and never appears in `_generated/api.d.ts`.
 */
export const CONVEX_RELEASE_SHA: string = "unknown"
export const CONVEX_RELEASE_DEPLOYED_AT: string | null = null
