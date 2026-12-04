"""The sync liveness check: what an operator alert runs against the status file.

Run as a subprocess with a fixed `--now`, the way a systemd unit runs it, so the
exit code under test is the one the alert sees.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "check-sync-health.py"
WRAPPER = Path(__file__).resolve().parents[1] / "daily-sync.sh"
NOW = "2026-12-04T12:00:00+00:00"


def check(status_file: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(SCRIPT), "--status-file", str(status_file), "--now", NOW, *args],
        capture_output=True,
        text=True,
        timeout=30,
    )


def attempt(outcome: str, finished: str, code: int = 0) -> dict:
    return {"outcome": outcome, "exit_code": code, "started": finished, "finished": finished}


@pytest.fixture
def status_file(tmp_path: Path) -> Path:
    return tmp_path / "daily-sync.status.json"


def write(path: Path, status: dict) -> Path:
    path.write_text(json.dumps(status))
    return path


def test_a_missing_status_file_is_unhealthy(status_file: Path) -> None:
    """The case the wrapper's own exit code can never report: it never ran."""
    result = check(status_file)

    assert result.returncode == 1
    assert "missing" in result.stdout


def test_an_unreadable_status_file_is_unhealthy(status_file: Path) -> None:
    status_file.write_text("{not json")

    assert check(status_file).returncode == 1


def test_a_recent_success_is_healthy(status_file: Path) -> None:
    write(
        status_file,
        {
            "last_attempt": attempt("success", "2026-12-04T02:20:00+00:00"),
            "last_core_success_at": "2026-12-04T02:20:00+00:00",
            "consecutive_degraded": 0,
        },
    )

    result = check(status_file)

    assert result.returncode == 0, result.stdout
    assert "healthy" in result.stdout


def test_a_recent_degraded_run_is_healthy(status_file: Path) -> None:
    write(
        status_file,
        {
            "last_attempt": attempt("degraded", "2026-12-04T02:20:00+00:00"),
            "last_core_success_at": "2026-12-04T02:20:00+00:00",
            "consecutive_degraded": 1,
        },
    )

    assert check(status_file).returncode == 0


def test_a_stale_core_success_is_unhealthy_even_when_runs_keep_happening(
    status_file: Path,
) -> None:
    """Production on 2026-12-04: the timer fires daily, every run fails."""
    write(
        status_file,
        {
            "last_attempt": attempt("failure", "2026-12-04T02:19:45+00:00", 1),
            "last_success": attempt("success", "2026-11-20T02:20:39+00:00"),
            "consecutive_failures": 14,
        },
    )

    result = check(status_file)

    assert result.returncode == 1
    assert "last core success" in result.stdout


def test_a_file_from_before_core_success_was_recorded_falls_back_to_last_success(
    status_file: Path,
) -> None:
    write(
        status_file,
        {
            "last_attempt": attempt("success", "2026-12-04T02:20:00+00:00"),
            "last_success": attempt("success", "2026-12-04T02:20:00+00:00"),
        },
    )

    assert check(status_file).returncode == 0


def test_the_core_age_threshold_is_configurable(status_file: Path) -> None:
    write(
        status_file,
        {
            "last_attempt": attempt("success", "2026-12-04T02:20:00+00:00"),
            "last_core_success_at": "2026-12-04T02:20:00+00:00",
        },
    )

    assert check(status_file, "--max-core-age-hours", "5").returncode == 1
    assert check(status_file, "--max-core-age-hours", "10").returncode == 0


def test_a_stopped_timer_is_unhealthy(status_file: Path) -> None:
    """Last attempt too old: the scheduler stopped firing."""
    write(
        status_file,
        {
            "last_attempt": attempt("success", "2026-12-02T02:20:00+00:00"),
            "last_core_success_at": "2026-12-02T02:20:00+00:00",
        },
    )

    result = check(status_file, "--max-core-age-hours", "100")

    assert result.returncode == 1
    assert "timer" in result.stdout


def test_a_long_degraded_streak_is_unhealthy_and_names_the_stage(status_file: Path) -> None:
    degraded = attempt("degraded", "2026-12-04T02:20:00+00:00")
    degraded["stages"] = [
        {"name": "roster", "tier": "core", "outcome": "ok"},
        {"name": "enrichment", "tier": "optional", "outcome": "failed", "error": "403"},
    ]
    write(
        status_file,
        {
            "last_attempt": degraded,
            "last_degraded": degraded,
            "last_core_success_at": "2026-12-04T02:20:00+00:00",
            "consecutive_degraded": 7,
        },
    )

    result = check(status_file)

    assert result.returncode == 1
    assert "enrichment" in result.stdout
    assert check(status_file, "--max-degraded", "0").returncode == 0


def test_a_skip_alone_does_not_refresh_core_success(status_file: Path) -> None:
    """A skipped tick (exit 75) is an attempt, not an ingestion."""
    write(
        status_file,
        {
            "last_attempt": attempt("skipped", "2026-12-04T02:17:05+00:00", 75),
            "last_core_success_at": "2026-12-02T02:20:00+00:00",
        },
    )

    result = check(status_file)

    assert result.returncode == 1
    assert "last core success" in result.stdout


def test_it_reads_what_the_wrapper_writes(tmp_path: Path) -> None:
    """End to end against the real wrapper with a stub pipeline: the field
    names the check reads are the ones the wrapper writes."""
    repo = tmp_path / "repo"
    (repo / "pipeline").mkdir(parents=True)
    (repo / "pipeline" / ".env").write_text(
        "CONVEX_URL=https://whimsical-bandicoot-307.convex.cloud\n"
    )
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    (bin_dir / "pixi").write_text(
        "#!/usr/bin/env bash\n"
        'if [ "${@: -2:1}" = "-c" ]; then\n'
        f'  exec "{sys.executable}" -c "${{@: -1}}"\n'
        "fi\n"
        "exit 0\n"
    )
    (bin_dir / "pixi").chmod(0o755)
    logs = tmp_path / "logs"
    subprocess.run(
        ["bash", str(WRAPPER)],
        env={
            "PATH": f"{bin_dir}:/usr/bin:/bin",
            "HOME": str(tmp_path),
            "BUNDESTRACK_REPO_ROOT": str(repo),
            "BUNDESTRACK_LOG_DIR": str(logs),
            "BUNDESTRACK_LOCK_FILE": str(repo / ".lock"),
            "BUNDESTRACK_WRITER_PATTERN": "no-such-process-[x]yz",
        },
        check=True,
        capture_output=True,
        timeout=60,
    )

    result = subprocess.run(
        [sys.executable, str(SCRIPT), "--status-file", str(logs / "daily-sync.status.json")],
        capture_output=True,
        text=True,
        timeout=30,
    )

    assert result.returncode == 0, result.stdout
