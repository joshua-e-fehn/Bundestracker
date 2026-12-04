#!/usr/bin/env python3
"""Is the daily sync alive? Exit non-zero if not — for an alert, not a human.

Reads the status file `scripts/daily-sync.sh` writes and answers one question
the wrapper cannot answer about itself: *has a run whose core stages all
succeeded finished recently?* The wrapper's own exit code says nothing on the
days it never starts — the timer disabled, the container down, the unit never
installed (which is how production froze at 2026-07-30 with nothing red
anywhere). Only a check that runs independently of it and reads its output can
see that, so this is that check.

Stdlib only, so it runs on the VPS host with the system `python3`, outside the
container whose failure it should be able to report.

    scripts/check-sync-health.py                       # default status file, 30 h
    scripts/check-sync-health.py --status-file PATH --max-core-age-hours 30

Unhealthy (exit 1) when any of:

- the status file is missing or unreadable — the wrapper never ran here;
- the last *core* success (`last_core_success_at`, or `last_success.finished`
  for a file written before that field existed) is older than
  `--max-core-age-hours`, or there has never been one;
- the last attempt of any kind is older than `--max-attempt-age-hours` — the
  scheduler stopped firing, even if the last run it did fire was fine;
- `consecutive_degraded` has reached `--max-degraded` (0 disables): an optional
  stage has been failing for that many runs in a row. Degraded runs are
  successes, so without this a broken optional source is never seen.

Exit 0 when healthy, 2 on bad arguments. One line per problem on stdout, so the
journal of a failing unit says why.
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

DEFAULT_STATUS_FILE = Path(__file__).resolve().parents[1] / ".logs" / "daily-sync.status.json"
#: A day plus the wrapper's own 6 h runtime bound: a tick that runs long still
#: lands inside it, a tick that did not happen at all does not.
DEFAULT_MAX_CORE_AGE_HOURS = 30.0
DEFAULT_MAX_ATTEMPT_AGE_HOURS = 30.0
DEFAULT_MAX_DEGRADED = 7

EXIT_HEALTHY = 0
EXIT_UNHEALTHY = 1


def _parse_time(value: object) -> datetime | None:
    """An ISO-8601 timestamp from `date -Is`, or None if absent or unreadable."""
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    # `date -Is` always carries an offset; a naive value is read as UTC rather
    # than as whatever zone the checking host happens to be in.
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def _last_core_success(status: dict[str, Any]) -> datetime | None:
    explicit = _parse_time(status.get("last_core_success_at"))
    if explicit is not None:
        return explicit
    # A file from before the wrapper recorded core success separately: then a
    # `last_success` was a run where every stage, core included, succeeded.
    success = status.get("last_success")
    return _parse_time(success.get("finished")) if isinstance(success, dict) else None


def _age(now: datetime, then: datetime) -> str:
    hours = (now - then).total_seconds() / 3600
    return f"{hours:.1f} h ago ({then.isoformat()})"


def check(
    status_file: Path,
    *,
    now: datetime,
    max_core_age: timedelta,
    max_attempt_age: timedelta,
    max_degraded: int,
) -> list[str]:
    """Every reason the sync is unhealthy; an empty list means healthy."""
    try:
        status = json.loads(status_file.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return [f"status file missing: {status_file} — the daily sync has never run here"]
    except (OSError, ValueError) as error:
        return [f"status file unreadable: {status_file}: {error}"]
    if not isinstance(status, dict):
        return [f"status file is not a JSON object: {status_file}"]

    problems: list[str] = []

    core = _last_core_success(status)
    if core is None:
        problems.append("no core success recorded — the sync has never ingested successfully")
    elif now - core > max_core_age:
        problems.append(
            f"last core success {_age(now, core)} is older than "
            f"{max_core_age.total_seconds() / 3600:g} h"
        )

    attempt = status.get("last_attempt")
    attempted = _parse_time(attempt.get("finished")) if isinstance(attempt, dict) else None
    if attempted is None:
        problems.append("no attempt recorded")
    elif now - attempted > max_attempt_age:
        problems.append(
            f"last attempt {_age(now, attempted)} is older than "
            f"{max_attempt_age.total_seconds() / 3600:g} h — is the timer running?"
        )
    elif isinstance(attempt, dict) and attempt.get("outcome") not in (None, "success"):
        # Context, not a problem by itself: the age checks above decide health.
        print(f"note: last attempt was {attempt.get('outcome')} (exit {attempt.get('exit_code')})")

    degraded = int(status.get("consecutive_degraded", 0) or 0)
    if max_degraded > 0 and degraded >= max_degraded:
        failing = sorted(
            {
                stage.get("name", "?")
                for stage in (status.get("last_degraded") or {}).get("stages", [])
                if isinstance(stage, dict) and stage.get("outcome") == "failed"
            }
        )
        problems.append(
            f"{degraded} consecutive degraded runs (threshold {max_degraded}) — optional "
            f"stage(s) failing: {', '.join(failing) or 'see the log'}"
        )

    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--status-file", type=Path, default=DEFAULT_STATUS_FILE)
    parser.add_argument(
        "--max-core-age-hours", type=float, default=DEFAULT_MAX_CORE_AGE_HOURS, metavar="H"
    )
    parser.add_argument(
        "--max-attempt-age-hours", type=float, default=DEFAULT_MAX_ATTEMPT_AGE_HOURS, metavar="H"
    )
    parser.add_argument(
        "--max-degraded",
        type=int,
        default=DEFAULT_MAX_DEGRADED,
        metavar="N",
        help="alert after N consecutive degraded runs (0 disables)",
    )
    parser.add_argument("--now", help=argparse.SUPPRESS)  # tests: a fixed clock
    args = parser.parse_args(argv)

    now = _parse_time(args.now) if args.now else datetime.now(UTC)
    if now is None:
        parser.error(f"--now is not an ISO-8601 timestamp: {args.now}")

    problems = check(
        args.status_file,
        now=now,
        max_core_age=timedelta(hours=args.max_core_age_hours),
        max_attempt_age=timedelta(hours=args.max_attempt_age_hours),
        max_degraded=args.max_degraded,
    )
    if problems:
        for problem in problems:
            print(f"UNHEALTHY: {problem}")
        return EXIT_UNHEALTHY
    print(f"healthy: {args.status_file}")
    return EXIT_HEALTHY


if __name__ == "__main__":
    sys.exit(main())
