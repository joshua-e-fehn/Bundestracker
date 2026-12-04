# Release and rollback

How Bundestracker production is released, how to tell what is live, and how to
go back. This is the only deploy procedure. Anything else (a bare
`vercel deploy`, a bare `bunx convex deploy`, `bun run build:full`) skips the
stamps described below, and the result cannot be traced to a commit.

## What production is made of

Production has three independently deployed parts. **Merging to `main`
deploys none of them.**

| Part | Runs on | Deployed by | Reports its commit at |
|---|---|---|---|
| Frontend | Vercel (CLI deploys; no Git link) | `scripts/deploy-prod.sh` | `GET https://www.bundestracker.de/api/version` |
| Backend | Convex `whimsical-bandicoot-307` | `scripts/deploy-prod.sh` | query `meta:getVersion` |
| Pipeline | VPS daily sync (`ops/systemd/`) | `scripts/release-pipeline.sh <sha>` | `/opt/data/bundestrack-release/current/RELEASE` (line 1) |

Together the three SHAs are the **release triple**. Every run of
`deploy-prod.sh` appends one JSON line to
`/opt/data/bundestrack-release/deploys.jsonl` with the triple, the previous
frontend and backend SHAs, the Vercel deployment URL, and an outcome
(`success`, `partial` or `failed`). That file is the release history. Read it
before you roll anything back.

### How each part is stamped

- **Frontend.** `webapp/next.config.ts` calls `resolveBuildInfo`
  (`webapp/lib/build-info.ts`) once per build and inlines `sha`, `dirty` and
  `builtAt`. A Vercel CLI upload contains no `.git`, so the remote build
  cannot run `git` itself. `deploy-prod.sh` passes
  `--build-env NEXT_PUBLIC_GIT_SHA=<sha>` and also
  `--meta gitSha=<sha>`, which shows the SHA on the deployment in the Vercel
  dashboard and API. The footer shows the same value as "Version abc1234".
- **Backend.** `webapp/convex/lib/release.generated.ts` is committed with
  the value `"unknown"`. `deploy-prod.sh` writes the SHA into that file,
  pushes, and restores the file with `git checkout`. The stamp is bundled
  into the same push it describes, so the two cannot drift apart. A hand-run
  `convex deploy` honestly reports `"unknown"`. No schema change and no env
  var are involved.
- **Pipeline.** `scripts/release-pipeline.sh` already writes the `RELEASE`
  file. It is unchanged here.

## Compatibility: which pairs are safe

The frontend calls backend functions by name, and the backend validates
arguments and return values. So the question is whether this frontend's
calls exist on this backend with the same shapes.

- **Same SHA on both halves is always compatible.** Every release and every
  rollback should end in this state.
- **Backend newer than frontend** is safe when the backend change was
  additive: new functions, new optional arguments, new optional fields. That
  is the intended state *during* a release, because Convex ships first. It is
  also why every PR must keep the backend additive. See "Convex schema
  deploys" in the agents' notes: a new required field on a populated table
  fails the whole deploy.
- **Frontend newer than backend** is the broken direction. Pages call
  functions that do not exist yet, and `useQuery` fails after the page has
  rendered. `deploy-prod.sh` never produces this state on purpose.
- **Pipeline vs backend.** The pipeline posts to `/api/pipeline/*` routes in
  `webapp/convex/http.ts`. When a release changes those routes or an ingest
  mutation, pin the pipeline to the same SHA **after** the backend is live.
  Otherwise the pipeline can stay where it is. The script reminds you when
  the two differ.

## Releasing

Run this from a clean checkout of the commit you want to ship. The commit must
already be merged to `origin/main`. Use a fresh worktree, not a shared
checkout another agent might be editing:

```bash
cd /opt/data/workspace/Bundestrack && git fetch origin
wt switch --create release/$(date +%Y%m%d) --base origin/main --no-cd --format=json
cd <returned path>/webapp && bun install
bunx vercel@latest link --yes --project bundestracker --scope <team> --token "$VERCEL_TOKEN"

cd .. && scripts/deploy-prod.sh --dry-run   # every gate + target check, deploys nothing
scripts/deploy-prod.sh
```

Credentials the script expects in the shell (it never prints them):

- **Convex:** either `CONVEX_DEPLOY_KEY` for the production deployment, or
  a logged-in CLI with `CONVEX_DEPLOYMENT` naming it. Step 5 refuses either
  one if it resolves anywhere other than `whimsical-bandicoot-307`.
- **Vercel:** `VERCEL_TOKEN` (or a logged-in CLI), plus the link file written
  by `vercel link`. Set `BUNDESTRACK_VERCEL_PROJECT_ID` to the `bundestracker`
  project's id so a link to the wrong project is refused.

The script does the following, in order, and stops at the first failure:

1. **Refuses** a dirty tree, or a HEAD that is not an ancestor of
   `origin/main`. Also refuses a missing `webapp/.vercel/project.json`, or one
   linking a project other than `$BUNDESTRACK_VERCEL_PROJECT_ID` when that
   variable is set.
2. Reads what is live now (frontend, backend, pipeline) and prints it.
3. **Gates:** `check:codegen`, `lint`, `typecheck`, `bun test`.
4. **Production build** against the production Convex URLs, with
   `CONVEX_DEPLOY_KEY` removed so `bun run build` cannot deploy Convex itself.
   This step comes first so a broken frontend stops the release while both
   halves are untouched. Before, `bun run build` deployed Convex first and
   then compiled, so a compile error left a new backend behind an old
   frontend.
5. **Target check:** `convex deploy --dry-run` must name
   `whimsical-bandicoot-307`. `webapp/.env.local` has pointed at a different,
   empty deployment before. The check is overridable via
   `BUNDESTRACK_EXPECTED_DEPLOYMENT`.
6. **Convex:** stamps, runs `bunx convex deploy -y --codegen disable
   --message "release <sha>"`, restores the stamp file, then polls
   `meta:getVersion` until it reports the SHA.
7. **Vercel:** `vercel deploy --prod --yes` with the SHA as build env and
   meta, then polls `/api/version` until it reports the SHA.
8. Appends the triple to `deploys.jsonl`.

Exit codes: `0` released, `1` refused or failed before anything changed in
production, `2` **partial** (Convex is live, the frontend is not). Read the
"Partial release" section below on a `2`.

Before you start, check that no pipeline run is in progress
(`pgrep -f "bundestrack.cli"`). A Convex deploy during an ingest is normally
harmless because every write is an upsert. A schema change during an ingest
can still fail mid-batch.

## Verifying what is live

Any time, from anywhere:

```bash
# frontend
curl -s https://www.bundestracker.de/api/version
# → {"sha":"<40 hex>","dirty":false,"builtAt":"2026-…Z"}

# backend
curl -s -X POST https://whimsical-bandicoot-307.convex.cloud/api/query \
  -H 'Content-Type: application/json' \
  -d '{"path":"meta:getVersion","args":{},"format":"json"}'
# → {"status":"success","value":{"sha":"<40 hex>","deployedAt":"2026-…Z"}}

# pipeline
head -1 /opt/data/bundestrack-release/current/RELEASE

# history
tail -n 5 /opt/data/bundestrack-release/deploys.jsonl | python3 -m json.tool --json-lines
```

How to read the results:

| Observation | Meaning |
|---|---|
| frontend SHA = backend SHA | a coherent release |
| `/api/version` → 404 | the frontend predates ENG-312, so its commit is unknowable from the site |
| `meta:getVersion` → `Server Error` / "Could not find public function" | the backend predates ENG-312 |
| `sha: "unknown"` | deployed without `deploy-prod.sh`; treat as untracked |
| `dirty: true` | built from uncommitted changes; the SHA is only approximate |

To map a Vercel deployment id (`dpl_…`) to a commit, run
`vercel inspect <dpl id or url>`. For deployments made by this script, the
`gitSha` meta value is the answer, and
`vercel ls --environment production -m gitSha=<sha>` lists the deployments of a
given commit. Deployments made before this script
carry no such meta. The audit that opened ENG-312 found exactly that:
`dpl_5U8XeeBkJkZQw63KDK12AVeE3Z8T` cannot be traced to a commit. The first
release through `deploy-prod.sh` sets the baseline.

## Partial release (exit 2)

Convex is at the new SHA, and the frontend is at its previous one. This is the
"backend newer" state, which is safe when the release was additive. That is
the usual case.

1. Read the error. If `vercel deploy` failed for a transient reason
   (network, Vercel incident), re-run `scripts/deploy-prod.sh` from the same
   checkout. Re-deploying Convex at the same SHA is a no-op push and is
   harmless.
2. If the frontend build itself is broken on Vercel but passed locally, the
   usual cause is environment drift between the two. Compare
   `vercel env ls production` with what step 4 used. Fix it, then re-run.
3. If you cannot get the frontend out and the backend change was **not**
   additive, roll the backend back as described below.

## Rolling back

Use the history to choose a known-good SHA. This is the last `success` entry
before the bad one:

```bash
grep '"outcome": "success"' /opt/data/bundestrack-release/deploys.jsonl | tail -n 3
```

### Frontend only (fast, no rebuild)

Vercel keeps every production deployment. Re-pointing the domain takes
seconds:

```bash
cd webapp
vercel rollback <deployment_url from the log entry> --yes
curl -s https://www.bundestracker.de/api/version   # confirm the SHA
```

This is safe only if the target frontend is compatible with the **current**
backend. In practice that means the target is the same or an older SHA, and
the backend changes since then were additive. After `vercel rollback`, new
production deployments are no longer auto-assigned to the domain until one is
promoted. Check that the next `deploy-prod.sh` run verifies, since it polls
`/api/version` on the domain itself. If it reports `partial`, run
`vercel promote <new url> --yes`.

`rollback` does not append to `deploys.jsonl`. Add a line by hand
with the same shape (`"outcome": "rollback"`) so the history stays complete.

### Backend (and therefore both halves)

Convex has no function-level rollback, so you redeploy older code. The
simplest correct way is to release the old SHA again, both halves at once,
because the result is a same-SHA pair:

```bash
cd /opt/data/workspace/Bundestrack && git fetch origin
wt switch --create rollback/<short-sha> --base <good-sha> --no-cd --format=json
cd <returned path> && (cd webapp && bun install && bunx vercel@latest link …)
scripts/deploy-prod.sh
```

`<good-sha>` is an ancestor of `origin/main`, so the reviewed-commit check
passes. Caveats:

- **Schema.** Convex validates existing data against the schema being pushed.
  Rolling back past a change that *added* an optional field works. Rolling
  back past one that added a table or index drops that index, and data in a
  table the old schema does not declare makes the push fail. The failure is
  safe: nothing changes. In that case, roll forward with a fix instead.
- **Releases before ENG-312.** A SHA older than this change has no
  `scripts/deploy-prod.sh` and no stamp files. Deploy it by hand from a clean
  checkout at that SHA, Convex first:
  `cd webapp && bunx convex deploy -y --codegen disable`, then
  `vercel deploy --prod --yes`. Both halves will then report as
  absent/404 or `unknown`. Log the SHA in `deploys.jsonl` by hand.

### Pipeline

```bash
cd /opt/data/workspace/Bundestrack && scripts/release-pipeline.sh <good-sha>
```

This flips `current` atomically. The next scheduled run uses the new code,
and a run already in progress keeps the code it started with
(`scripts/daily-sync.sh` resolves `current` once). See `ops/systemd/README.md`.
Roll the pipeline back **before** the backend when a release changed an ingest
route. An old backend receiving new-shape posts rejects them, and that failure
is safe. A new pipeline posting to an old backend whose route does not exist
fails the stage, and the watermark stays put, so that is safe too. Either way,
re-check the next run's status file.

## Not covered here

- Convex environment variables (`bunx convex env set`) and Vercel env vars are
  not part of a release and are not versioned by it. Record any change to
  them in `deploys.jsonl` by hand.
- Data. A rollback restores code, not rows. The pipeline's writes are upserts
  on natural keys, so re-running a sync after a rollback is the repair path
  for data the bad release wrote.
