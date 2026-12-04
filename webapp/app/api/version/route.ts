import { currentBuild } from "@/lib/build-info"

/**
 * `GET /api/version`: `{ sha, dirty, builtAt }` for the frontend build serving
 * this request. It is the frontend half of the release pair. The backend half
 * is the Convex query `meta:getVersion`. docs/operations/release-and-rollback.md
 * says how to compare the two.
 *
 * `no-store` so a CDN or browser cache never answers for a deployment that has
 * since been replaced. Being sure which build is live is the whole job here.
 */
export function GET() {
  return Response.json(currentBuild(), { headers: { "Cache-Control": "no-store" } })
}
