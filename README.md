# Bundestracker

Objective activity tracker for members of the German Bundestag. A "GitHub contributions graph for MPs" — transparent, measurable parliamentary activity based on publicly available official data.

## Structure

- `pipeline/` — Python data pipeline (fetches Bundestag API data, writes to Convex)
- `webapp/` — Next.js 16 + Convex + shadcn/ui frontend

## Tech Stack

- **Monorepo:** Pixi
- **Frontend:** Next.js 16, Bun, shadcn/ui, Tailwind CSS, Biome
- **Backend:** Convex
- **Auth:** Better Auth (convex-dev/better-auth), Google OAuth (GitHub is built
  but off — see below)
- **Data Pipeline:** Python (httpx, pydantic, Ruff)
- **i18n:** Bilingual DE/EN, German default

## Getting started

Prerequisites: [Pixi](https://pixi.sh) and [Bun](https://bun.sh) ≥ 1.2. Pixi
provides Python; Bun is not on conda-forge so it is installed separately.

```bash
pixi install          # solve and install the Python environment
pixi run install-web  # bun install in webapp/
```

That is the whole bootstrap for the gates: `pixi run lint`, `typecheck`, `test`
and `build` all pass from a clean checkout with **no Convex credentials**. Two
things make that true:

- `webapp/convex/_generated/` is committed rather than ignored. It has to be —
  `bunx convex codegen` needs a deployment it has access to, so ignoring it put
  a Convex login between a new contributor and the ability to run the tests.
  `pixi run check-codegen` keeps the committed copy honest.
- The build falls back to placeholder Convex URLs when none are configured.
  `NEXT_PUBLIC_CONVEX_URL` and `NEXT_PUBLIC_CONVEX_SITE_URL` are validated at
  **build** time (`webapp/lib/convex-url.ts`), so `bun run build` used to fail
  outright without them; `webapp/scripts/build-env-defaults.sh` supplies a
  well-formed pair **only when both are unset and the build is not deploying**.
  A half-configured pair, or any build carrying `CONVEX_DEPLOY_KEY`, `VERCEL` or
  `VERCEL_ENV`, still fails loudly — a shipped build must name its real backend,
  and the validator is untouched.

The full argument for both is in `webapp/README.md`.

Running the *app* does need a real deployment. This writes `webapp/.env.local`
and regenerates `convex/_generated/`:

```bash
cd webapp && bunx convex dev
```

See `webapp/.env.example`, which also lists the auth secrets; those are set on
the Convex deployment with `bunx convex env set`, not in a file.

## Commands

Every task runs from the repo root through Pixi, covering both languages:

```bash
pixi run dev          # Next.js dev server (Turbopack)
pixi run build        # Production build of the webapp
pixi run pipeline     # Python data pipeline, e.g. `pixi run pipeline sync`
pixi run lint         # Ruff (Python) + Biome (TS)
pixi run format       # Ruff format + Biome, with safe fixes
pixi run typecheck    # tsc --noEmit
pixi run test         # pytest + bun test
```

Each has a per-language half if you want just one: `lint-python`, `lint-web`,
`test-python`, `test-web`, and so on. `pixi run check-codegen` asserts the
committed Convex types still match `webapp/convex/`.

Bun is the only JS package manager here — never npm, pnpm or yarn. The lockfile
is `bun.lock`.

`.github/workflows/ci.yml` runs exactly these tasks — codegen check, lint,
typecheck, test, then a production-equivalent build — on every push to `main`
and every pull request. It defines no gate of its own and sets no environment of
its own, so what CI checks and what you can run locally are the same list by
construction. With no deploy key and no configured Convex URLs, that build is
the Vercel *preview* build: every route compiled, nothing deployed.

## Deploying

Merging to `main` deploys nothing. Vercel has no Git link, and the Vercel build
skips Convex. Production is released with one command, from a clean checkout of
a merged commit:

```bash
scripts/deploy-prod.sh --dry-run   # gates + target check only
scripts/deploy-prod.sh             # Convex, then Vercel, then verify and log
```

It stamps both halves with the commit (`/api/version` and the Convex query
`meta:getVersion`) and records the frontend/backend/pipeline triple. For
verification, partial releases and rollback, see
[`docs/operations/release-and-rollback.md`](docs/operations/release-and-rollback.md).

## Auth

Signing in is **optional**. Every page is browsable without an account: the
platform is a public dashboard of public parliamentary data. An account only
saves custom activity-score weightings and a list of followed MPs.

**Google is the one provider that works today.** GitHub is built on both sides
and switched off: no OAuth app has been registered, so
`GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET` are unset on the Convex deployment.
`webapp/convex/betterAuth/auth.ts:75` registers the provider only when both are
present, and `webapp/lib/auth-providers.ts` keeps the button listed but
disabled. Enabling it is two `bunx convex env set` calls and flipping
`GITHUB_ENABLED`; both files say so at the point of decision.

That makes the deployment multi-user by design — anyone who completes the OAuth
callback gets an account. `webapp/proxy.ts` is a deliberate pass-through and
gates nothing; see `webapp/lib/auth-routes.ts`.

## How the Python pipeline reaches a TypeScript database

Convex has no Python client. The pipeline POSTs to `/api/pipeline/*` on the
deployment, routed by `webapp/convex/http.ts` to mutations that upsert records,
authenticating with a shared key in an `Authorization: Bearer` header. Details
in `pipeline/README.md`.

The daily sync runs from a system cron calling `pixi run pipeline sync`. Convex's
own crons handle in-Convex aggregation; the API fetch happens in Python.
