#!/usr/bin/env bash
# Skip Convex deploy when no CONVEX_DEPLOY_KEY is set (Vercel preview builds).
# Production builds set CONVEX_DEPLOY_KEY and will deploy normally.
# Use `bun run build:full` to force convex deploy locally.
#
# ⚠ This deploys the backend *before* `next build` runs, so a failing compile
# leaves a new backend behind the old frontend. That is why production is not
# released through `bun run build`: scripts/deploy-prod.sh compiles first,
# strips CONVEX_DEPLOY_KEY from the build, and deploys each half itself.
set -euo pipefail

if [ -n "${CONVEX_DEPLOY_KEY:-}" ]; then
  echo "▸ CONVEX_DEPLOY_KEY found — deploying Convex…"
  bunx convex deploy
else
  echo "▸ No CONVEX_DEPLOY_KEY — skipping Convex deploy (preview build)"
fi
