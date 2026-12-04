#!/usr/bin/env bash
# Deploys Bundestracker to production, both halves, in order. Use this and
# nothing else.
#
#   scripts/deploy-prod.sh            # gates → Convex → Vercel → verify → log
#   scripts/deploy-prod.sh --dry-run  # gates and target check only; deploys nothing
#
# Merging to main deploys nothing. Vercel has no Git link and the Vercel build
# skips Convex, because CONVEX_DEPLOY_KEY is not set there. Before this script,
# each half was pushed by hand, so no one could say which commit was live
# (ENG-312). This script fixes the order and stamps each half with the commit it
# was built from. Then it reads the stamps back from production and appends the
# release triple to a log:
#
#   frontend  GET  $SITE/api/version        → {sha, dirty, builtAt}
#   convex    POST $CONVEX/api/query meta:getVersion → {sha, deployedAt}
#   pipeline  $RELEASE_DIR/current/RELEASE  (pinned by scripts/release-pipeline.sh)
#
# Runbook, verification and rollback: docs/operations/release-and-rollback.md.
#
# ## Order, and why the build check comes first
#
# Convex goes first and Vercel second. A new frontend running against an old
# backend calls queries that do not exist yet. A new backend serving the
# previous frontend is the compatible direction, provided every change is
# additive (see the runbook). The old `bun run build` had a bad failure mode:
# when CONVEX_DEPLOY_KEY was set it deployed Convex and then ran `next build`,
# so a build error left a new backend behind an old frontend. Here, the full
# production compile runs locally against the production URLs *before* Convex
# is touched. A frontend that cannot build stops the release while both halves
# are still unchanged.
#
# ## Refusals (exit 1, nothing deployed)
#
#   - uncommitted or untracked changes: the stamp would name code that is not
#     what shipped
#   - HEAD not on $BASE (default origin/main): unreviewed code
#   - Convex dry run not targeting $EXPECTED_DEPLOYMENT: the wrong backend
#   - webapp/.vercel/project.json missing, or (with BUNDESTRACK_VERCEL_PROJECT_ID
#     set) linking a different project
#   - any gate failing
#
# Exit 2 means the release is partial: Convex deployed and Vercel failed or did
# not verify. The log records it as "partial" and the runbook covers recovery.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
WEBAPP="$REPO_ROOT/webapp"
RELEASE_FILE_REL="webapp/convex/lib/release.generated.ts"

EXPECTED_DEPLOYMENT="${BUNDESTRACK_EXPECTED_DEPLOYMENT:-whimsical-bandicoot-307}"
CONVEX_CLOUD_URL="https://${EXPECTED_DEPLOYMENT}.convex.cloud"
CONVEX_SITE_URL="https://${EXPECTED_DEPLOYMENT}.convex.site"
SITE_URL="${BUNDESTRACK_SITE_URL:-https://www.bundestracker.de}"
BASE="${BUNDESTRACK_DEPLOY_BASE:-origin/main}"
RELEASE_DIR="${BUNDESTRACK_RELEASE_DIR:-/opt/data/bundestrack-release}"
# Beside the pipeline releases rather than in a checkout, because worktrees are
# deleted after merge and the history has to outlive them.
DEPLOY_LOG="${BUNDESTRACK_DEPLOY_LOG:-$RELEASE_DIR/deploys.jsonl}"
VERIFY_ATTEMPTS="${BUNDESTRACK_VERIFY_ATTEMPTS:-30}"
VERIFY_INTERVAL="${BUNDESTRACK_VERIFY_INTERVAL:-10}"

dry_run=false
case "${1:-}" in
  "") ;;
  --dry-run) dry_run=true ;;
  *) echo "usage: scripts/deploy-prod.sh [--dry-run]" >&2; exit 64 ;;
esac

say() { echo "▸ $*" >&2; }
die() { echo "✖ $*" >&2; exit 1; }

# --- preconditions ------------------------------------------------------------

cd "$REPO_ROOT"

[ -z "$(git status --porcelain)" ] || {
  git status --short >&2
  die "working tree is not clean. Commit or remove the changes above: the release stamp must name exactly the code that ships."
}

say "fetching ${BASE%%/*}"
git fetch -q "${BASE%%/*}"
sha="$(git rev-parse --verify "HEAD^{commit}")"
git merge-base --is-ancestor "$sha" "$BASE" ||
  die "HEAD $sha is not on $BASE. Deploy a reviewed, merged commit."

[ -f "$WEBAPP/.vercel/project.json" ] ||
  die "webapp/.vercel/project.json is missing. Link the project first (see the runbook)."
vercel_project="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["projectId"])' \
  "$WEBAPP/.vercel/project.json")"
# Optional pin, like the Convex one. The checked-out link file has named a
# project other than the one serving the domain before; set this to refuse that.
if [ -n "${BUNDESTRACK_VERCEL_PROJECT_ID:-}" ] && [ "$vercel_project" != "$BUNDESTRACK_VERCEL_PROJECT_ID" ]; then
  die "webapp/.vercel/project.json links $vercel_project, not $BUNDESTRACK_VERCEL_PROJECT_ID."
fi

pipeline_sha="unknown"
if [ -r "$RELEASE_DIR/current/RELEASE" ]; then
  pipeline_sha="$(head -n1 "$RELEASE_DIR/current/RELEASE")"
fi

# --- reading production's stamps ----------------------------------------------

# Prints the frontend's sha, or "unreachable".
frontend_sha() {
  curl -fsS --max-time 15 -H "Cache-Control: no-cache" "$SITE_URL/api/version" 2>/dev/null |
    python3 -c 'import json,sys; print(json.load(sys.stdin)["sha"])' 2>/dev/null ||
    echo unreachable
}

# Prints the backend's sha; "absent" if meta:getVersion does not exist yet (any
# deploy before this script), "unreachable" if the request failed.
convex_sha() {
  curl -fsS --max-time 15 -X POST "$CONVEX_CLOUD_URL/api/query" \
    -H "Content-Type: application/json" \
    -d '{"path":"meta:getVersion","args":{},"format":"json"}' 2>/dev/null |
    python3 -c '
import json, sys
body = json.load(sys.stdin)
print(body["value"]["sha"] if body.get("status") == "success" else "absent")
' 2>/dev/null || echo unreachable
}

# Polls until $1 (a function) prints $2.
await_sha() {
  local reader="$1" want="$2" got="" i
  for ((i = 1; i <= VERIFY_ATTEMPTS; i++)); do
    got="$("$reader")"
    [ "$got" = "$want" ] && return 0
    sleep "$VERIFY_INTERVAL"
  done
  say "$reader still reports $got after $VERIFY_ATTEMPTS attempts (want $want)"
  return 1
}

previous_frontend="$(frontend_sha)"
previous_convex="$(convex_sha)"

say "release      $sha"
say "live now     frontend=$previous_frontend convex=$previous_convex pipeline=$pipeline_sha"
say "targets      convex=$EXPECTED_DEPLOYMENT vercel=$vercel_project site=$SITE_URL"

# --- the release log ----------------------------------------------------------

# Appends one JSON line. Arguments: outcome, frontend verified, vercel url, convex verified.
record() {
  mkdir -p "$(dirname "$DEPLOY_LOG")"
  python3 - "$DEPLOY_LOG" "$1" "$sha" "$2" "$3" "$4" "$pipeline_sha" \
    "$previous_frontend" "$previous_convex" "$EXPECTED_DEPLOYMENT" "$vercel_project" \
    "${stamped_at:-}" <<'PY'
import datetime, json, os, sys
(path, outcome, sha, fe_ok, url, cx_ok, pipeline, prev_fe, prev_cx,
 deployment, project, stamped_at) = sys.argv[1:]
entry = {
    "at": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
    "outcome": outcome,
    "release": sha,
    "frontend": {"sha": sha if fe_ok == "true" else prev_fe, "verified": fe_ok == "true",
                 "deployment_url": url or None, "vercel_project": project},
    "convex": {"sha": sha if cx_ok == "true" else prev_cx, "verified": cx_ok == "true",
               "deployment": deployment,
               "deployed_at": (stamped_at or None) if cx_ok == "true" else None},
    "pipeline": {"sha": pipeline},
    "previous": {"frontend": prev_fe, "convex": prev_cx},
    "operator": os.environ.get("USER") or None,
}
with open(path, "a", encoding="utf-8") as f:
    f.write(json.dumps(entry) + "\n")
PY
  say "recorded $1 in $DEPLOY_LOG"
}

# --- gates --------------------------------------------------------------------

cd "$WEBAPP"
say "gates: codegen, lint, typecheck, test"
bun run check:codegen
bun run lint
bun run typecheck
bun test

# The production compile against the production URLs, with the deploy key
# removed so `bun run build` cannot deploy Convex by itself. This is the step
# that used to fail *after* the backend had already shipped.
say "gate: production build against $EXPECTED_DEPLOYMENT (no deploy)"
env -u CONVEX_DEPLOY_KEY -u VERCEL -u VERCEL_ENV \
  NEXT_PUBLIC_CONVEX_URL="$CONVEX_CLOUD_URL" \
  NEXT_PUBLIC_CONVEX_SITE_URL="$CONVEX_SITE_URL" \
  NEXT_PUBLIC_SITE_URL="$SITE_URL" \
  NEXT_PUBLIC_GIT_SHA="$sha" \
  bun run build

# Several Convex deployments are reachable with this host's credentials,
# another app's among them, and webapp/.env.local has named the wrong one
# before. A dry run prints its target, so check that before pushing anything.
say "checking the Convex target"
target_report="$(bunx convex deploy --dry-run -y --codegen disable 2>&1)" ||
  { echo "$target_report" >&2; die "convex deploy --dry-run failed"; }
grep -q "$EXPECTED_DEPLOYMENT" <<<"$target_report" || {
  echo "$target_report" >&2
  die "convex deploy does not target $EXPECTED_DEPLOYMENT. Fix CONVEX_DEPLOY_KEY / CONVEX_DEPLOYMENT."
}

if [ "$dry_run" = true ]; then
  say "dry run: every gate passed; nothing deployed, nothing recorded"
  exit 0
fi

# --- Convex -------------------------------------------------------------------

# Stamp, push, restore. The trap restores the committed placeholder on every
# exit path, so a failed push cannot leave a dirty tree behind.
cd "$REPO_ROOT"
trap 'git -C "$REPO_ROOT" checkout -q -- "$RELEASE_FILE_REL"' EXIT
stamped_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
cat >"$RELEASE_FILE_REL" <<EOF
// Stamped by scripts/deploy-prod.sh for this push only. Never commit this.
export const CONVEX_RELEASE_SHA: string = "$sha"
export const CONVEX_RELEASE_DEPLOYED_AT: string | null = "$stamped_at"
EOF

say "deploying Convex → $EXPECTED_DEPLOYMENT"
cd "$WEBAPP"
# `--codegen disable`: convex/_generated is committed, and regenerating it here
# would dirty tracked files with output from whatever CLI version runs this.
if ! bunx convex deploy -y --codegen disable --message "release $sha"; then
  record failed false "" false
  die "convex deploy failed. Nothing changed on Vercel; production is still the previous pair."
fi
git -C "$REPO_ROOT" checkout -q -- "$RELEASE_FILE_REL"

convex_ok=false
await_sha convex_sha "$sha" && convex_ok=true
if [ "$convex_ok" != true ]; then
  record partial false "" false
  echo "✖ Convex deployed but meta:getVersion does not report $sha. Vercel not deployed." >&2
  exit 2
fi
say "Convex verified: meta:getVersion = $sha"

# --- Vercel -------------------------------------------------------------------

# A CLI deploy uploads webapp/ without .git, so the remote build cannot run
# `git rev-parse`. The SHA is passed as a build env (lib/build-info.ts) and also
# as deployment metadata, so the Vercel dashboard and API show it too.
say "deploying Vercel (production)"
if ! vercel_url="$(vercel deploy --prod --yes \
  --build-env "NEXT_PUBLIC_GIT_SHA=$sha" --meta "gitSha=$sha")"; then
  record partial false "" true
  echo "✖ vercel deploy failed after Convex shipped $sha. See 'Partial release' in the runbook." >&2
  exit 2
fi
vercel_url="$(tail -n1 <<<"$vercel_url")"

frontend_ok=false
await_sha frontend_sha "$sha" && frontend_ok=true
if [ "$frontend_ok" != true ]; then
  record partial false "$vercel_url" true
  echo "✖ $vercel_url deployed but $SITE_URL/api/version does not report $sha." >&2
  exit 2
fi

record success true "$vercel_url" true
say "released $sha: frontend ✓ convex ✓ (pipeline $pipeline_sha)"
if [ "$pipeline_sha" != "$sha" ]; then
  say "note: the pipeline release is $pipeline_sha. If this release changes pipeline/ or an ingest" \
    "mutation, pin it with scripts/release-pipeline.sh $sha"
fi
