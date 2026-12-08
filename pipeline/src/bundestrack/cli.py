"""Command-line entry point for the Bundestrack pipeline.

Four commands, matching the four times data moves:

    init                 first full fetch of the current electoral period
    sync                 daily incremental fetch (what the cron runs)
    backfill --wp 20     one named electoral period, start to finish
    repair-vote-sources  re-ingest ballots re-published under a new XLSX URL
    reingest-protocols   re-parse every protocol of a period after a parser change
    scores               recompute activity scores now, without waiting

Every command is a thin shell here: argument parsing and reporting only. The
fetching lives in `bundestrack.api`, the transforms in `bundestrack.models` and
`bundestrack.pipeline.transform`, and the orchestration in
`bundestrack.pipeline.sync`.

    python -m bundestrack.cli sync
    pixi run pipeline sync

Exit codes matter to the cron that runs this: a run in which any *core* stage
failed exits non-zero, even though the other stages committed their work. The
alternative — reporting success because *most* of it worked — is how a source
stays broken for a week.

A run in which only *optional* stages failed (`pipeline.sync.OPTIONAL_STAGES`:
enrichment, seating) is **degraded**: it exits 0, because the records it exists
to ingest landed, and says DEGRADED on stderr and in `--report-json`. Failing it
instead is how the schedule stayed red for 14 days over a community source's
403 — red that no longer distinguished "nothing ingested" from "no portraits".
"""

from __future__ import annotations

import json
import logging
import os
import signal
import sys
import tempfile
from pathlib import Path

import click

from bundestrack import __version__
from bundestrack.api.stammdaten import StammdatenClient
from bundestrack.config import ConfigError, get_settings
from bundestrack.pipeline import sync as pipeline
from bundestrack.pipeline.state import load_state

logger = logging.getLogger("bundestrack")

# The Wahlperiode Bundestrack tracks by default; `backfill` takes an explicit
# `--wp` for the historical ones. Defined in the pipeline, not here, so the
# orchestration and the CLI cannot disagree about which period is current.
CURRENT_ELECTORAL_PERIOD = pipeline.CURRENT_WAHLPERIODE


def _configure_logging(verbose: bool) -> None:
    logging.basicConfig(
        level=logging.DEBUG if verbose else logging.INFO,
        format="%(asctime)s %(levelname)-8s %(name)s: %(message)s",
        datefmt="%H:%M:%S",
        stream=sys.stderr,
    )


@click.group(context_settings={"help_option_names": ["-h", "--help"]})
@click.version_option(__version__, prog_name="bundestrack")
@click.option("-v", "--verbose", is_flag=True, help="Debug-level logging.")
@click.option(
    "--dry-run",
    is_flag=True,
    help="Fetch and transform, but write nothing to Convex.",
)
@click.pass_context
def cli(ctx: click.Context, verbose: bool, dry_run: bool) -> None:
    """Bundestrack — Bundestag activity data pipeline."""
    _configure_logging(verbose)
    ctx.ensure_object(dict)
    ctx.obj["dry_run"] = dry_run
    ctx.obj["settings"] = get_settings()


@cli.command()
@click.pass_context
def init(ctx: click.Context) -> None:
    """Full initial backfill of the current electoral period.

    Hours, sequentially: WP21 is 80 537 activities over ~806 pages plus 90
    protocols and every named ballot, and the Enodia WAF IP-blocks a pipeline
    that hurries (docs/api-research.md §2.6).
    """
    _run(
        ctx,
        "init",
        electoral_period=CURRENT_ELECTORAL_PERIOD,
        run=lambda **kwargs: pipeline.init(CURRENT_ELECTORAL_PERIOD, **kwargs),
    )


@cli.command()
@click.option(
    "--since",
    metavar="DATE",
    help="ISO date to fetch changes from. Defaults to the last recorded sync.",
)
@click.option(
    "--report-json",
    type=click.Path(dir_okay=False, path_type=Path),
    metavar="PATH",
    help="Also write the run's per-stage outcome here as JSON (for the scheduler).",
)
@click.pass_context
def sync(ctx: click.Context, since: str | None, report_json: Path | None) -> None:
    """Daily incremental sync. This is what the system cron runs."""
    _run(
        ctx,
        "sync",
        electoral_period=CURRENT_ELECTORAL_PERIOD,
        since=since,
        report_json=report_json,
        run=lambda **kwargs: pipeline.sync(CURRENT_ELECTORAL_PERIOD, since=since, **kwargs),
    )


@cli.command()
@click.option(
    "--wp",
    "electoral_period",
    type=int,
    required=True,
    metavar="N",
    help="Wahlperiode to backfill, e.g. 20.",
)
@click.pass_context
def backfill(ctx: click.Context, electoral_period: int) -> None:
    """Backfill one named electoral period.

    Older periods return less, for structural reasons the run reports rather
    than hides: no committee data before the current period (§6.4), no protocol
    XML before WP18 (§5.2), no vote sheets before roughly WP17 (§4.1).
    """
    _run(
        ctx,
        "backfill",
        electoral_period=electoral_period,
        run=lambda **kwargs: pipeline.backfill(electoral_period, **kwargs),
    )


@cli.command("backfill-vote-vorgang")
@click.option(
    "--wp",
    "electoral_period",
    type=int,
    default=CURRENT_ELECTORAL_PERIOD,
    show_default=True,
    metavar="N",
    help="Wahlperiode whose late Vorgang links to patch.",
)
@click.pass_context
def backfill_vote_vorgang(ctx: click.Context, electoral_period: int) -> None:
    """Patch late ballot → Vorgang links and outcomes without re-ingesting.

    Also fills `voteSheets.result` (DIP's `beschlusstenor`) on ballots stored
    with an empty one, from the same walk, under the same no-guess rule.

    Bounded and idempotent: it walks the referrals for the period once, then
    pages through voteSheets missing a procedure and patches only those the
    referral walk resolved. Never writes null, never re-attributes a ballot's
    existing procedure — a `conflicts` count above 0 is a signal the operator
    reads, not something this run acts on.

    Cheaper than `--full` backfill on a populated period, and safe on prod:
    the alternative would run `load_votes` from scratch, which is the M2
    failure mode. Run this after ingest reports 0 declarations on a ballot
    that should have some — the missing link is almost always the reason.
    """
    settings = ctx.obj["settings"]
    dry_run = ctx.obj["dry_run"]
    try:
        if not dry_run:
            settings.require_convex_http_url()
            settings.require_pipeline_api_key()
        totals = pipeline.backfill_vote_vorgang(
            electoral_period, settings=settings, dry_run=dry_run
        )
    except ConfigError as error:
        raise click.ClickException(str(error)) from error
    click.echo(
        f"WP{electoral_period}: scanned {totals['sheets_scanned']} unresolved sheets, "
        f"sent {totals['patches_sent']} patches "
        f"({totals['patched']} patched, {totals['unchanged']} already correct, "
        f"{totals['conflicts']} conflicts, {totals['unknown']} unknown)."
    )
    if "outcomes_sheets_scanned" in totals:
        click.echo(
            f"WP{electoral_period}: scanned {totals['outcomes_sheets_scanned']} ballots "
            f"with no outcome, sent {totals['outcomes_patches_sent']} "
            f"({totals['outcomes_patched']} given their DIP outcome, "
            f"{totals['outcomes_unchanged']} already correct, "
            f"{totals['outcomes_conflicts']} conflicts, {totals['outcomes_unknown']} unknown)."
        )
    if totals["conflicts"]:
        # A row that already carried a *different* Vorgang than the referral
        # walk now names is a real disagreement, and this route deliberately
        # does not silently rewrite it. Loud so an operator investigates.
        click.echo(
            f"⚠ {totals['conflicts']} ballot(s) already carry a different Vorgang. "
            "Investigate before rerunning; a re-attribution needs a deliberate migration.",
            err=True,
        )


@cli.command("backfill-dossier-outcomes")
@click.option(
    "--wp",
    "electoral_period",
    type=int,
    default=CURRENT_ELECTORAL_PERIOD,
    show_default=True,
    metavar="N",
    help="Wahlperiode whose documented roles and outcomes to fill.",
)
@click.pass_context
def backfill_dossier_outcomes(ctx: click.Context, electoral_period: int) -> None:
    """Fill the unscored "documented contributions and outcomes" read model.

    The one-off for a period ingested before ENG-371; the daily sync keeps it
    current afterwards. Three sequential DIP walks filtered to bills, motions
    and inquiries (~781 requests for WP21). Writes only the dossier tables —
    no roster, activity or feed rows — and moves no sync watermark.
    """
    _run(
        ctx,
        "backfill-dossier-outcomes",
        electoral_period=electoral_period,
        run=lambda **kwargs: pipeline.backfill_dossier_outcomes(electoral_period, **kwargs),
    )


@cli.command("repair-vote-sources")
@click.option(
    "--wp",
    "electoral_period",
    type=int,
    default=CURRENT_ELECTORAL_PERIOD,
    show_default=True,
    metavar="N",
    help="Wahlperiode whose ballot URLs to reconcile.",
)
@click.pass_context
def repair_vote_sources(ctx: click.Context, electoral_period: int) -> None:
    """Re-ingest ballots whose stored XLSX URL the listing no longer serves.

    The Bundestag sometimes re-publishes a ballot's workbook under a new URL
    and lets the old one 404. The daily sync catches that for recent ballots;
    this walks the period's whole listing, downloads only the sheets whose URL
    is not already stored, and upserts them. Idempotent — a rerun downloads
    nothing for a ballot it already repaired.
    """
    _run(
        ctx,
        "repair-vote-sources",
        electoral_period=electoral_period,
        run=lambda **kwargs: pipeline.repair_vote_sources(electoral_period, **kwargs),
    )


@cli.command("reingest-protocols")
@click.option(
    "--wp",
    "electoral_period",
    type=int,
    default=CURRENT_ELECTORAL_PERIOD,
    show_default=True,
    metavar="N",
    help="Wahlperiode whose protocols to re-parse.",
)
@click.pass_context
def reingest_protocols(ctx: click.Context, electoral_period: int) -> None:
    """Re-parse and re-write every plenary protocol of a period.

    For a parser change: `backfill` skips every sitting whose XML hash is
    unchanged, so new rows parsed out of old XML (Fragestunde turns, ENG-362)
    and new columns (`zuProtokoll`, `segmentKind`, ENG-364) never reach
    Convex through it. Each sitting is replaced — upserted, then pruned to the
    new parse — so renumbered segments leave nothing stale. Idempotent.
    """
    _run(
        ctx,
        "reingest-protocols",
        electoral_period=electoral_period,
        run=lambda **kwargs: pipeline.reingest_protocols(electoral_period, **kwargs),
    )


@cli.command()
@click.option(
    "--wp",
    "electoral_period",
    type=int,
    default=CURRENT_ELECTORAL_PERIOD,
    show_default=True,
    metavar="N",
    help="Wahlperiode to rescore.",
)
@click.option(
    "--month",
    metavar="YYYY-MM",
    help="Also recompute this month. Omit to recompute period totals only.",
)
@click.option(
    "--all-months",
    is_flag=True,
    help="Recompute every month of the period. What a backfill needs.",
)
@click.pass_context
def scores(ctx: click.Context, electoral_period: int, month: str | None, all_months: bool) -> None:
    """Recompute activity scores now, rather than at the nightly cron.

    The scoring runs in Convex over rows already stored, so this triggers and
    paginates it rather than computing anything here. Worth running after a
    backfill: the cron recomputes the current month plus the period total, so a
    backfill's older months would otherwise stay at zero.

    `--all-months` is the form a backfill wants. Every month of a historical
    period is one the nightly sweep will never revisit, and the profile trend
    graphs read those monthly rows — a period scored on its total alone renders
    as a flat "not computed" line for its whole span.
    """
    settings = ctx.obj["settings"]
    dry_run = ctx.obj["dry_run"]
    if month and all_months:
        raise click.UsageError("--month and --all-months are mutually exclusive.")
    try:
        if not dry_run:
            settings.require_convex_http_url()
            settings.require_pipeline_api_key()
        months = _period_months(electoral_period) if all_months else None
        if all_months and not months:
            # An open or unknown span. Refused rather than silently falling back
            # to the period total, which would look like it had done the work.
            raise click.ClickException(
                f"WP{electoral_period} has no closed date range in the Stammdaten dump, so "
                "its months cannot be enumerated. It is either the current period — whose "
                "months the nightly cron reaches anyway — or one the dump does not cover. "
                "Use --month to name one."
            )
        scored = pipeline.recompute_scores(
            electoral_period, month=month, months=months, settings=settings, dry_run=dry_run
        )
    except ConfigError as error:
        raise click.ClickException(str(error)) from error
    span = f" across {len(months)} months" if months else ""
    click.echo(f"Recomputed {scored} scores for WP{electoral_period}{span}.")


def _period_months(electoral_period: int) -> list[str]:
    """Every `YYYY-MM` a period spans, from the roster's own mandate dates.

    Costs one ~950 KB download of a dump the backfill just fetched anyway. The
    alternative — a hardcoded table of election dates — is a second source of
    truth for something this dump already states, and one that a period nobody
    has met yet would not be in.
    """
    client = StammdatenClient()
    try:
        dump = client.fetch()
    finally:
        client.close()
    return pipeline.months_in(*dump.wahlperiode_window(electoral_period))


_WP_OPTION = click.option(
    "--wp",
    "electoral_period",
    type=int,
    default=CURRENT_ELECTORAL_PERIOD,
    show_default=True,
    metavar="N",
    help="Wahlperiode to act on.",
)


@cli.command("resync-activities")
@_WP_OPTION
@click.pass_context
def resync_activities(ctx: click.Context, electoral_period: int) -> None:
    """Re-read a period's whole activity stream (Bundestag and Bundesrat).

    Gives rows ingested before ENG-366/368 their `chamber` and `documentNumber`.
    Upserts only; hours for WP21, sequentially. Follow with `backfill-signers`.
    """
    _run(
        ctx,
        "resync-activities",
        electoral_period=electoral_period,
        run=lambda **kwargs: pipeline.resync_activities(electoral_period, **kwargs),
    )


@cli.command("backfill-signers")
@_WP_OPTION
@click.pass_context
def backfill_signers(ctx: click.Context, electoral_period: int) -> None:
    """Recount co-signers (`activities.signerCount`) for a stored period.

    Reads Convex only. Run after `resync-activities`; idempotent.
    """
    settings = ctx.obj["settings"]
    dry_run = ctx.obj["dry_run"]
    try:
        if not dry_run:
            settings.require_convex_http_url()
            settings.require_pipeline_api_key()
    except ConfigError as error:
        raise click.ClickException(str(error)) from error
    documents = pipeline.backfill_signer_counts(
        electoral_period, settings=settings, dry_run=dry_run
    )
    click.echo(f"WP{electoral_period}: scheduled the signer recount of {documents} documents.")


@cli.command()
@_WP_OPTION
@click.pass_context
def offices(ctx: click.Context, electoral_period: int) -> None:
    """Rebuild a period's government offices and Präsidium.

    Stammdaten merged with bundestrack/pipeline/government_offices.json; run after
    editing that file. Touches no DIP endpoint.
    """
    _run(
        ctx,
        "offices",
        electoral_period=electoral_period,
        run=lambda **kwargs: pipeline.refresh_government_offices(electoral_period, **kwargs),
    )


@cli.command()
@_WP_OPTION
@click.pass_context
def absences(ctx: click.Context, electoral_period: int) -> None:
    """Replay a period's documented absences.

    Posts bundestrack/pipeline/mandate_absences.json for the period, replacing
    what is stored; run after editing that file, then `scores` so ranks and
    the reference pick it up. Touches no DIP endpoint.
    """
    _run(
        ctx,
        "absences",
        electoral_period=electoral_period,
        run=lambda **kwargs: pipeline.refresh_mandate_absences(electoral_period, **kwargs),
    )


@cli.command()
@click.pass_context
def status(ctx: click.Context) -> None:
    """Print the resolved configuration and exit.

    Written for the cron host: it answers "is this box configured?" without
    making a single API call or writing anything.
    """
    settings = ctx.obj["settings"]
    click.echo(f"bundestrack {__version__}")
    click.echo(f"  Convex URL:    {settings.convex_url or '(unset)'}")
    click.echo(f"  Convex HTTP:   {_convex_http_url(settings)}")
    click.echo(f"  DIP base URL:  {settings.bundestag_api_base_url}")
    click.echo(f"  DIP API key:   {'set' if settings.bundestag_api_key else '(unset)'}")
    click.echo(f"  Pipeline key:  {'set' if settings.pipeline_api_key else '(unset)'}")
    click.echo(f"  Electoral period: {CURRENT_ELECTORAL_PERIOD}")

    state = load_state(settings.state_path)
    click.echo(f"  State file:    {settings.state_path}")
    click.echo(f"    Last run:    {state.last_run or '(never)'}")
    # Per stream, because they diverge on purpose: a stage that failed keeps
    # its own window, and one mark lagging the others is exactly the thing an
    # operator needs to see rather than an average that hides it.
    marks = state.stream_watermarks(CURRENT_ELECTORAL_PERIOD)
    click.echo(f"    Watermarks:  {'(none)' if not marks else ''}")
    for stream, mark in marks.items():
        click.echo(f"      {stream}: {mark}")
    click.echo(f"    Stammdaten:  {state.stammdaten_version or '(unknown)'}")
    # §7.3's retry list. Surfaced here because it is the one number that says
    # whether the roster snapshot is keeping up with reality.
    click.echo(f"    Quarantine:  {len(state.quarantine)} unresolved names")


def _convex_http_url(settings: object) -> str:
    """The ingestion URL as `status` should show it — resolved, or why not."""
    try:
        return settings.require_convex_http_url()  # type: ignore[attr-defined]
    except ConfigError:
        return "(unset)"


def _run(
    ctx: click.Context,
    stage: str,
    *,
    electoral_period: int,
    run: object,
    since: str | None = None,
    report_json: Path | None = None,
) -> None:
    """Shared body of the three data commands.

    They differ only in which records they ask for, so the config check, the
    reporting and the exit code live here once.
    """
    settings = ctx.obj["settings"]
    dry_run = ctx.obj["dry_run"]

    logger.info(
        "%s: electoral period %s%s%s",
        stage,
        electoral_period,
        f", since {since}" if since else "",
        " (dry run)" if dry_run else "",
    )

    try:
        settings.require_api_key()
        if not dry_run:
            # Both, before a fetch that costs hours: the ingestion API denies
            # on an unset key rather than allowing (webapp/convex/http.ts), so
            # the alternative is discovering it as a 401 at the first write.
            settings.require_convex_http_url()
            settings.require_pipeline_api_key()
    except ConfigError as error:
        raise click.ClickException(str(error)) from error

    report = run(settings=settings, dry_run=dry_run)  # type: ignore[operator]
    click.echo(report.summary())
    if report_json is not None:
        _write_json_atomically(report_json, report.as_dict())
    if report.outcome == pipeline.OUTCOME_DEGRADED:
        # Exit 0: the core records landed. Loud anyway, so a degraded streak is
        # seen — the wrapper records it and `check-sync-health.py` can alert.
        failed = ", ".join(s.name for s in report.stages if not s.ok)
        click.echo(
            f"DEGRADED: optional stage(s) failed ({failed}); every core stage succeeded. "
            "The failed stages retry on the next run.",
            err=True,
        )
    elif report.outcome == pipeline.OUTCOME_FAILURE:
        # Non-zero even though the stages that succeeded committed their work.
        # A cron that sees success because most of it worked is how a broken
        # source stays broken.
        raise click.ClickException(
            "One or more core stages failed — see the report above. Their records are "
            "re-fetched on the next run; every write is an upsert."
        )


def _write_json_atomically(path: Path, payload: object) -> None:
    """Write-then-rename in the target's directory, so a reader never sees half."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, indent=2)
            handle.write("\n")
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


class Terminated(BaseException):
    """SIGTERM, raised where the run happens to be.

    A `BaseException` so the per-stage `_guard`, which catches `Exception`,
    does not swallow it and carry on to the next stage: a stop request ends the
    run. It does unwind through `sync`'s `finally`, which saves the state — the
    marks of the stages that *finished*. Python's default SIGTERM action skips
    that `finally`, so a scheduler timeout used to discard every completed
    stage's progress and the next tick redid all of it. The stage that was cut
    off never advanced its mark, so it is re-read, which is the safe direction.
    """


def _terminate(signum: int, _frame: object) -> None:
    raise Terminated(f"signal {signum}")


def main() -> None:
    """Console-script entry point (`bundestrack`, `python -m bundestrack.cli`)."""
    signal.signal(signal.SIGTERM, _terminate)
    try:
        cli(obj={})
    except Terminated:
        logger.error("Stopped by SIGTERM — completed stages were saved; the rest re-run next time")
        sys.exit(143)


if __name__ == "__main__":
    main()
