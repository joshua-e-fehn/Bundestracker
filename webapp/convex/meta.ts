import { v } from "convex/values"
import { query } from "./_generated/server"
import { CONVEX_RELEASE_DEPLOYED_AT, CONVEX_RELEASE_SHA } from "./lib/release.generated"

/**
 * Which commit the deployed functions came from. This is the backend half of
 * the release pair (the frontend half is `/api/version`).
 *
 * Public and unauthenticated, like every read here. A commit SHA of a public
 * repository is not a secret, and the operator checking a deploy has no
 * session. Reads no tables, so it costs nothing and cannot fail on data.
 *
 * `sha` is `"unknown"` when the functions were pushed some other way than
 * `scripts/deploy-prod.sh`. See convex/lib/release.generated.ts.
 */
export const getVersion = query({
  args: {},
  returns: v.object({
    sha: v.string(),
    deployedAt: v.union(v.null(), v.string()),
  }),
  handler: async () => ({
    sha: CONVEX_RELEASE_SHA,
    deployedAt: CONVEX_RELEASE_DEPLOYED_AT,
  }),
})
