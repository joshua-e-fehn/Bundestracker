"""The production deploy entrypoint: refusals, order, stamping, the release log.

Hermetic, like test_daily_sync.py. The script runs inside a throwaway git repo
with a local bare `origin`. `bun`, `bunx`, `vercel` and `curl` are stubs on PATH.
The stubs keep a fake production in a state directory: `convex deploy` copies the
stamp it was handed into "live Convex", and `vercel deploy` copies its
`--build-env` SHA into "live frontend". `curl` reads both back. Nothing here
reaches a network, Vercel or a Convex deployment.
"""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "deploy-prod.sh"
TARGET = "whimsical-bandicoot-307"
PLACEHOLDER = (
    'export const CONVEX_RELEASE_SHA: string = "unknown"\n'
    "export const CONVEX_RELEASE_DEPLOYED_AT: string | null = null\n"
)

STUBS = {
    # Every gate passes unless STUB_FAIL names its subcommand.
    "bun": """
echo "bun $*" >> "$STATE/calls"
[ "${STUB_FAIL:-}" = "bun:$2" ] && exit 1
[ "$1 $2" = "run build" ] && echo "$NEXT_PUBLIC_GIT_SHA" > "$STATE/build-sha"
exit 0
""",
    "bunx": """
echo "bunx $*" >> "$STATE/calls"
if [[ " $* " == *" --dry-run "* ]]; then
  echo "Would deploy to ${STUB_TARGET:-whimsical-bandicoot-307}"; exit 0
fi
[ "${STUB_FAIL:-}" = "convex" ] && exit 1
# Convex bundles the file as it is at push time; that is what goes live.
sha=$(sed -n 's/.*CONVEX_RELEASE_SHA: string = "\\(.*\\)"/\\1/p' convex/lib/release.generated.ts)
echo "$sha" > "$STATE/convex"
exit 0
""",
    "vercel": """
echo "vercel $*" >> "$STATE/calls"
[ "${STUB_FAIL:-}" = "vercel" ] && exit 1
for arg in "$@"; do
  case "$arg" in NEXT_PUBLIC_GIT_SHA=*) echo "${arg#*=}" > "$STATE/frontend" ;; esac
done
echo "Inspect: https://vercel.example/inspect"
echo "https://bundestracker-abc.vercel.app"
""",
    "curl": """
if [[ " $* " == *"/api/version"* ]]; then
  printf '{"sha":"%s","dirty":false,"builtAt":null}' "$(cat "$STATE/frontend")"
else
  printf '{"status":"success","value":{"sha":"%s","deployedAt":null}}' "$(cat "$STATE/convex")"
fi
""",
}


def git(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(repo), *args], check=True, capture_output=True, text=True
    ).stdout.strip()


@pytest.fixture
def env(tmp_path: Path) -> dict:
    origin = tmp_path / "origin.git"
    repo = tmp_path / "repo"
    subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(origin)], check=True)
    (repo / "scripts").mkdir(parents=True)
    (repo / "webapp" / "convex" / "lib").mkdir(parents=True)
    (repo / "webapp" / ".vercel").mkdir()
    shutil.copy(SCRIPT, repo / "scripts" / "deploy-prod.sh")
    (repo / "webapp" / "convex" / "lib" / "release.generated.ts").write_text(PLACEHOLDER)
    (repo / "webapp" / ".vercel" / "project.json").write_text('{"projectId":"prj_test"}')
    (repo / ".gitignore").write_text(".vercel\n")
    git(tmp_path, "init", "-q", "-b", "main", str(repo))
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "add", ".")
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init")
    git(repo, "remote", "add", "origin", str(origin))
    git(repo, "push", "-q", "origin", "main")

    state = tmp_path / "state"
    state.mkdir()
    (state / "convex").write_text("old-convex\n")
    (state / "frontend").write_text("old-frontend\n")
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for name, body in STUBS.items():
        stub = bin_dir / name
        stub.write_text("#!/usr/bin/env bash\n" + body)
        stub.chmod(0o755)

    release = tmp_path / "release"
    (release / "pipeline-sha").mkdir(parents=True)
    (release / "pipeline-sha" / "RELEASE").write_text("p1p1p1\n2026-10-21 fix\n")
    (release / "current").symlink_to("pipeline-sha")
    return {"repo": repo, "state": state, "bin": bin_dir, "release": release}


def run(env: dict, *args: str, **extra: str) -> subprocess.CompletedProcess[str]:
    environment = {
        "PATH": f"{env['bin']}:/usr/bin:/bin",
        "HOME": str(env["repo"].parent),
        "STATE": str(env["state"]),
        "BUNDESTRACK_RELEASE_DIR": str(env["release"]),
        "BUNDESTRACK_VERIFY_ATTEMPTS": "2",
        "BUNDESTRACK_VERIFY_INTERVAL": "0",
        **extra,
    }
    return subprocess.run(
        ["bash", str(env["repo"] / "scripts" / "deploy-prod.sh"), *args],
        env=environment,
        capture_output=True,
        text=True,
        timeout=60,
    )


def calls(env: dict) -> list[str]:
    path = env["state"] / "calls"
    return path.read_text().splitlines() if path.exists() else []


def log(env: dict) -> list[dict]:
    path = env["release"] / "deploys.jsonl"
    return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []


def deployed(env: dict) -> list[str]:
    return [c for c in calls(env) if " --dry-run " not in f" {c} " and "deploy" in c]


def test_a_release_deploys_convex_then_vercel_and_records_the_triple(env) -> None:
    sha = git(env["repo"], "rev-parse", "HEAD")

    result = run(env)

    assert result.returncode == 0, result.stderr
    order = [c.split()[0] for c in deployed(env)]
    assert order == ["bunx", "vercel"], "Convex must ship before Vercel"
    assert f"NEXT_PUBLIC_GIT_SHA={sha}" in deployed(env)[1]
    assert (env["state"] / "build-sha").read_text().strip() == sha
    [entry] = log(env)
    assert entry["outcome"] == "success"
    assert entry["frontend"] == {
        "sha": sha,
        "verified": True,
        "deployment_url": "https://bundestracker-abc.vercel.app",
        "vercel_project": "prj_test",
    }
    assert entry["convex"]["sha"] == sha and entry["convex"]["verified"]
    assert entry["convex"]["deployment"] == TARGET
    assert entry["pipeline"] == {"sha": "p1p1p1"}
    assert entry["previous"] == {"frontend": "old-frontend", "convex": "old-convex"}
    release_file = env["repo"] / "webapp" / "convex" / "lib" / "release.generated.ts"
    assert release_file.read_text() == PLACEHOLDER, "the stamp must not outlive the push"
    assert git(env["repo"], "status", "--porcelain") == ""


def test_the_build_gate_runs_before_anything_is_deployed(env) -> None:
    result = run(env, STUB_FAIL="bun:build")

    assert result.returncode == 1
    assert deployed(env) == []
    assert log(env) == []


def test_a_dirty_tree_is_refused_before_any_gate(env) -> None:
    (env["repo"] / "webapp" / "stray.ts").write_text("// uncommitted\n")

    result = run(env)

    assert result.returncode == 1
    assert "not clean" in result.stderr
    assert calls(env) == []


def test_a_commit_not_on_origin_main_is_refused(env) -> None:
    repo = env["repo"]
    (repo / "unreviewed.txt").write_text("x\n")
    git(repo, "add", ".")
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "local only")

    result = run(env)

    assert result.returncode == 1
    assert "is not on origin/main" in result.stderr
    assert calls(env) == []


def test_the_wrong_convex_target_is_refused(env) -> None:
    result = run(env, STUB_TARGET="intent-goshawk-405")

    assert result.returncode == 1
    assert "does not target" in result.stderr
    assert deployed(env) == []


def test_dry_run_deploys_and_records_nothing(env) -> None:
    result = run(env, "--dry-run")

    assert result.returncode == 0, result.stderr
    assert deployed(env) == []
    assert log(env) == []


def test_a_failed_convex_push_never_reaches_vercel_and_restores_the_stamp(env) -> None:
    result = run(env, STUB_FAIL="convex")

    assert result.returncode == 1
    assert not any(c.startswith("vercel") for c in calls(env))
    assert log(env)[0]["outcome"] == "failed"
    assert git(env["repo"], "status", "--porcelain") == ""


def test_a_failed_vercel_deploy_is_recorded_as_partial(env) -> None:
    sha = git(env["repo"], "rev-parse", "HEAD")

    result = run(env, STUB_FAIL="vercel")

    assert result.returncode == 2
    [entry] = log(env)
    assert entry["outcome"] == "partial"
    assert entry["convex"] == {
        "sha": sha,
        "verified": True,
        "deployment": TARGET,
        "deployed_at": entry["convex"]["deployed_at"],
    }
    assert entry["frontend"]["sha"] == "old-frontend"
    assert not entry["frontend"]["verified"]


def test_a_vercel_link_to_another_project_is_refused_when_pinned(env) -> None:
    result = run(env, BUNDESTRACK_VERCEL_PROJECT_ID="prj_real")

    assert result.returncode == 1
    assert "links prj_test, not prj_real" in result.stderr
    assert calls(env) == []
