# Daily ingestion schedule (VPS host)

Production freshness depends on one thing running every day: the WP21
incremental sync. Until 2026-10-21 nothing ran it — `scripts/daily-sync.sh`
documented a crontab line that was never installed, and production froze at
2026-07-30 (see `EVIDENCE.md` on the `fix-daily-ingestion` branch).

## Shape

```
VPS host (srv1608974, Etc/UTC)
  bundestrack-daily-sync.timer      02:17 UTC daily, Persistent=true
  └─ bundestrack-daily-sync.service docker exec into the Hermes container
       └─ /opt/data/bundestrack-release/current/scripts/daily-sync.sh
            ├─ refuses any Convex read/write host but whimsical-bandicoot-307 (exit 78)
            ├─ flock .daily-sync.lock + pgrep for unlocked writers     (exit 75, skipped)
            ├─ timeout 6h (TERM, KILL +60 s)                           (exit 124)
            ├─ pixi run --frozen pipeline sync ← code: current/pipeline/src
            │                            ← env/state: /opt/data/workspace/Bundestrack
            ├─ log    /opt/data/workspace/Bundestrack/.logs/daily-sync.log
            └─ status /opt/data/workspace/Bundestrack/.logs/daily-sync.status.json
```

If the container is not answering (e.g. right after a boot), `ExecStartPre`
waits up to 10 minutes for it before the run is attempted. A timeout sends
SIGTERM; the pipeline then saves the marks of every completed stage before
exiting 143, so the next tick resumes rather than restarts.

**Failure visibility.** Every attempt is recorded in the status file, and a
failed or timed-out run leaves the unit `failed` (`systemctl --failed`).

**Core vs optional stages.** Not every stage is equal. `enrichment`
(portraits, contact, abgeordnetenwatch occupation) and `seating` (a synthetic
visualisation) are *optional* — `OPTIONAL_STAGES` in
`pipeline/src/bundestrack/pipeline/sync.py`. Every other stage is *core*. A run
in which only optional stages failed is **degraded**: it exits 0, the unit
stays green, and the status file records `outcome: "degraded"` with the failing
stage. A core failure still fails the run (exit 1). This exists because an
abgeordnetenwatch 403 kept the unit red for 14 days (2026-11-20 → 2026-12-04)
while activities, questions and motions ingested every day — red that no
longer told anyone whether data was arriving.

The host never sees a secret: `pipeline/.env` stays in the container's
checkout. The timeout lives in the wrapper, not only in systemd, because
stopping `docker exec` does not stop the process it started.

`daily-sync.status.json` (rewritten atomically — temp file + rename — after
every attempt):

| field | meaning |
|---|---|
| `last_attempt` | every attempt, skipped ones included; `stages` lists each stage's `name`, `tier` (core/optional), `outcome` (ok/failed) and a bounded `error` |
| `last_success` / `last_success_at` | last run where **every** stage succeeded |
| `last_degraded` | last run where only optional stages failed |
| `last_failure` | last failed, timed-out or misconfigured run |
| `last_core_success_at` | last run whose core stages all succeeded (success or degraded) — what data freshness depends on |
| `consecutive_failures` | reset by any core success |
| `consecutive_degraded` | reset only by a full success |

A skipped tick (exit 75: lock held, or another writer running) updates only
`last_attempt`, and leaves the unit green (`SuccessExitStatus=75`).

## Health check (alerting)

The unit's own state cannot report the day it never runs — a disabled timer,
a container that never came up, a unit that was never installed (how
production froze at 2026-07-30 with nothing red). `scripts/check-sync-health.py`
reads the status file and exits 1 when:

- the status file is missing or unreadable;
- the last core success is older than `--max-core-age-hours` (default 30);
- the last attempt of any kind is older than `--max-attempt-age-hours`
  (default 30) — the timer stopped firing;
- `consecutive_degraded` ≥ `--max-degraded` (default 7, `0` disables) — an
  optional source has been broken for a week.

It is stdlib Python, so it runs on the host against the bind-mounted status
file, independent of the container and of the sync itself:

```bash
python3 /docker/hermes-agent-vspa/data/workspace/Bundestrack/scripts/check-sync-health.py \
  --status-file /docker/hermes-agent-vspa/data/workspace/Bundestrack/.logs/daily-sync.status.json
```

Wire it as its own timer (not as `OnFailure=` of the sync — that would never
fire on the days the sync does not run) and hang the alert off the *check's*
failure:

```ini
# /etc/systemd/system/bundestrack-sync-health.service
[Unit]
Description=Bundestrack daily sync health check
OnFailure=<your-alert-unit>@%n.service

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 /docker/hermes-agent-vspa/data/workspace/Bundestrack/scripts/check-sync-health.py \
  --status-file /docker/hermes-agent-vspa/data/workspace/Bundestrack/.logs/daily-sync.status.json

# /etc/systemd/system/bundestrack-sync-health.timer
[Timer]
# After the 02:17 sync plus its normal few minutes; hourly also works.
OnCalendar=*-*-* 08:00:00 UTC
Persistent=true

[Install]
WantedBy=timers.target
```

```bash
systemctl daemon-reload && systemctl enable --now bundestrack-sync-health.timer
systemctl start bundestrack-sync-health.service; systemctl status bundestrack-sync-health.service
```

The script is read from the main checkout, so it tracks `main` once pulled
there. Until an alert unit exists, `systemctl --failed` lists the check.

Also add `OnFailure=<your-alert-unit>@%n.service` to
`bundestrack-daily-sync.service` if you want an immediate alert on a core
failure rather than the next health-check tick. The host's existing alerters
(`camsocs-alert@`, `mya-backup-alert`) belong to other projects, so choosing
one is left to the operator.

## Install / update

Inside the container (or any shell with the repo):

```bash
cd /opt/data/workspace/Bundestrack
git fetch origin && scripts/release-pipeline.sh <reviewed-commit>   # pins current → <sha>
```

On the host:

```bash
install -m 0644 /docker/hermes-agent-vspa/data/workspace/Bundestrack/ops/systemd/bundestrack-daily-sync.{service,timer} \
  /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now bundestrack-daily-sync.timer
systemctl list-timers bundestrack-daily-sync.timer
```

The unit files are read from the main checkout at install time only; editing
them there changes nothing until they are re-installed.

The pinned commit is the third part of the release triple that
`scripts/deploy-prod.sh` records. See `docs/operations/release-and-rollback.md`
for when to move it along with a frontend or backend release.

## Operate

```bash
# run now (non-blocking), then follow it
systemctl start --no-block bundestrack-daily-sync.service
journalctl -u bundestrack-daily-sync.service -f
docker exec hermes-agent-vspa-hermes-agent-1 tail -f /opt/data/workspace/Bundestrack/.logs/daily-sync.log

# last outcome
docker exec hermes-agent-vspa-hermes-agent-1 cat /opt/data/workspace/Bundestrack/.logs/daily-sync.status.json

# pause (e.g. during a historical backfill — the wrapper also skips on its own)
systemctl stop bundestrack-daily-sync.timer
```

A failed core stage (an official source unreachable, an Enodia block that
outlasts the bounded retries in `api/base.py`) ends the run non-zero and is
recorded as `last_failure`; the failed stream keeps its watermark and is re-read
by the next tick. It does not loop. A failed optional stage is recorded as
`last_degraded` and retried the same way.
