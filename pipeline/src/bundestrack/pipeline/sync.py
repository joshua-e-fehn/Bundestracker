"""Orchestration: fetch → transform → load, in the order the joins allow.

The three entry points the CLI calls, plus the score trigger:

    init(wp)        full backfill of one period, roster first
    sync(wp)        daily incremental, filtered on `aktualisiert`
    backfill(wp)    init for a named historical period
    reingest_protocols(wp)  every protocol again, past the hash gate
    recompute_scores(wp)

`init` and `backfill` are the same function with different defaults, because
they are the same operation — the only difference is which period, and whether
the sources have data for it at all. That is stated once in `run_backfill`
rather than duplicated into two divergent code paths.

## The order is a dependency graph, not a preference

§11.1, and Convex enforces it: every ingestion mutation calls `requireMandate`
and rejects a record naming an MP who is not on the roster, so a batch posted
out of order fails as a 400 rather than as an orphan row.

    1. Stammdaten ZIP    → the roster, the name index, committees
    2. DIP /person       → the dipPersonId crosswalk (name-matched, §7.2)
    3. bundestag.de + abgeordnetenwatch → portraits, occupation, contact
    4. DIP /aktivitaet   → activities, questions, sponsors, the feed
    5. DIP /vorgang + /drucksache → motions
    6. Protocol XML      → speeches
    7. Named-vote XLSX   → ballots and per-MP votes (the only absences, §4.2)

Stages 3–7 depend on 1 and 2 and on nothing else, so a failure in one does not
invalidate the others — `run_backfill` reports per stage and continues.

Stage 3 is *ordered* after 2 rather than merely dependent on it: both write the
roster, and the columns they add ride on the same `mps` upsert
(`transform.mp_payload`), so going second means this run's rows carry the
enrichment as well as the crosswalk rather than only the crosswalk.

## Everything here is sequential, and that is load-bearing

Not a style choice. Every `*.bundestag.de` host sits behind the Enodia WAF,
which IP-blocks *all* of them at once on concurrent access and did not clear
across an hour of backoff (§2.6). `api.base` refuses a second concurrent
request rather than serialising it, so this module never needs to be careful —
it needs only to not be clever.

## Resumability

Every write is an upsert on a natural key, so a run that dies halfway is
re-run, not repaired. The watermark advances only to timestamps actually seen
(`pipeline.state`), and the quarantine survives across runs, so the two things
a crash could corrupt are the two things that are written last and atomically.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Iterable, Iterator, Sequence
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from typing import Any

from bundestrack.api.abgeordnetenwatch import (
    AbgeordnetenwatchClient,
    parse_mandates,
    parse_politicians,
    politician_stammdaten_index,
)
from bundestrack.api.base import BundestagAPIError
from bundestrack.api.dip import DIPClient
from bundestrack.api.mp_profiles import MPProfileClient
from bundestrack.api.protocols import ProtocolClient
from bundestrack.api.stammdaten import StammdatenClient
from bundestrack.api.votes import VoteClient
from bundestrack.config import Settings, get_settings
from bundestrack.models.dip import Aktivitaet, Plenarprotokoll
from bundestrack.models.enrichment import MPProfileLink, normalise_printed_name
from bundestrack.models.speeches import Protocol
from bundestrack.models.votes import VoteSheet, VoteSheetLink
from bundestrack.pipeline import transform
from bundestrack.pipeline.government_offices import merge_offices, stammdaten_age_days
from bundestrack.pipeline.join import MPResolver
from bundestrack.pipeline.load import (
    MAX_BATCH,
    BatchResult,
    ConvexAuthError,
    ConvexError,
    ConvexLoader,
)
from bundestrack.pipeline.mandate_absences import absence_payloads
from bundestrack.pipeline.state import (
    CONTACT_TTL,
    STREAM_ACTIVITIES,
    STREAM_MOTIONS,
    STREAM_PROTOCOLS,
    STREAM_REFERRALS,
    SyncState,
    load_state,
    save_state,
)

logger = logging.getLogger(__name__)

#: The Wahlperiode Bundestrack tracks by default.
CURRENT_WAHLPERIODE = 21

#: First period with protocol XML (§5.2). Earlier ones are PDF-only, so the
#: speech stage has nothing to fetch and says so rather than 404ing 200 times.
FIRST_XML_WAHLPERIODE = 18

#: Records to accumulate before posting. Below `load.MAX_BATCH` so a chunk is
#: one request, and small enough that an 80 537-record backfill streams through
#: memory rather than being collected into a list first.
STREAM_BATCH = 500

#: Activities per run above which zero §31 declarations counts as drift.
#: A period-scale run passes this comfortably; an incremental sync of a few
#: hundred activities does not, so a small stream with no declarations reads
#: as an ordinary quiet slice rather than an alarm. The base rate is roughly
#: 2–3 % of activities (`docs/api-research.md` §4.5), so 2 000 activities with
#: none is well past the noise floor. See L2 in
#: `/tmp/review-source-backed-ingestion-gaps.md`.
EXPLANATION_DRIFT_THRESHOLD = 2000


#: Stages whose failure degrades a run rather than failing it.
#:
#: Everything else is *core*: the official records Bundestrack exists to show
#: (roster, activities, motions, speeches, votes) and the derived figures read
#: off them. These two are not. `enrichment` is portraits, contact blocks and
#: occupation — supplementary columns, half of them from a community source
#: (abgeordnetenwatch) that the pipeline does not control; `seating` is a
#: synthetic visualisation (§9). When one of them breaks, the records still
#: landed, and a run that reports *failure* for that is how the scheduler went
#: red for 14 days (2026-11-20 → 2026-12-04, abgeordnetenwatch 403) while every
#: day's activities and motions ingested fine — the red stopped meaning anything.
#:
#: Degraded is not silent: the CLI says so, the wrapper records it as its own
#: outcome with a streak counter, and `scripts/check-sync-health.py` alerts on a
#: long one.
#:
#: `documented-outcomes` (ENG-371) is the unscored read model's bookkeeping: it
#: fails while a refused side write has left a gap only the backfill can fill.
OPTIONAL_STAGES = frozenset(
    {
        "enrichment",
        "seating",
        "bundesrat-activities",
        "government-offices",
        "mandate-absences",
        "documented-outcomes",
    }
)

#: Bundesrat `/aktivitaet` (`f.zuordnung=BR`, ENG-366): its own watermark,
#: because it is its own query and the Bundestag stream's mark says nothing
#: about how far this one got. A plain string key in `SyncState.watermarks`
#: like the streams in `pipeline.state`.
STREAM_BUNDESRAT = "bundesrat-activities"

#: The `f.zuordnung` value for the Bundesrat. `DIPClient` defaults every
#: stream to `BT` with `setdefault`, so passing this explicitly is all it
#: takes — and only `load_bundesrat_activities` does (§5.1 explains why the
#: rest of the pipeline must not mix Bundesrat documents in).
ZUORDNUNG_BR = "BR"

#: How old a Stammdaten dump may be before the roster stage warns (ENG-367).
#: The 2026-04-29 dump was seven months stale by December and missed 14
#: government office changes; eight weeks is two sitting-week cycles past any
#: routine refresh the Bundestag makes.
STAMMDATEN_MAX_AGE_DAYS = 56

#: `RunReport.outcome` values.
OUTCOME_SUCCESS = "success"
OUTCOME_DEGRADED = "degraded"
OUTCOME_FAILURE = "failure"

#: Known, unchanged ballots an incremental vote sync reads past before it stops
#: (ENG-304). The Bundestag sometimes re-publishes a ballot's workbook under a
#: new URL and lets the old one 404 — WP21 sitting 108 was replaced behind six
#: newer ballots — so stopping at the *first* stored ballot never notices it.
#: Comparing a listing link against the stored URLs costs no download, so this
#: only bounds how many listing pages a daily run reads: one page's worth (30
#: rows, `api.votes.LIST_PAGE_SIZE`). Older replacements are what
#: `repair_vote_sources` is for.
UNCHANGED_BALLOTS_BEFORE_STOP = 30


@dataclass
class StageReport:
    """What one stage of a run did.

    Collected rather than only logged so a run's summary is one object the CLI
    can print and a test can assert on — and so a stage that failed is
    reported as failed rather than as absent.
    """

    name: str
    result: BatchResult | None = None
    error: str | None = None
    #: Free-text notes: a period with no committee data, a skipped protocol.
    notes: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return self.error is None

    @property
    def optional(self) -> bool:
        return self.name in OPTIONAL_STAGES

    def as_dict(self) -> dict[str, Any]:
        """The machine-readable form the scheduler wrapper records."""
        entry: dict[str, Any] = {
            "name": self.name,
            "tier": "optional" if self.optional else "core",
            "outcome": "ok" if self.ok else "failed",
        }
        if self.error:
            # Bounded: a WAF answers with a whole HTML page as the "detail".
            entry["error"] = self.error[:300]
        return entry

    def __str__(self) -> str:
        if self.error:
            return f"{self.name}: FAILED — {self.error}"
        if self.result is not None:
            body = str(self.result)
        # A stage with notes but no counters did something it does not measure
        # in rows — seating, or a period whose source publishes nothing. Saying
        # "nothing to do" above a note describing what it did reads as a bug.
        elif self.notes:
            body = "see below"
        else:
            body = "nothing to do"
        return f"{self.name}: {body}" + ("".join(f"\n    {n}" for n in self.notes))


@dataclass
class RunReport:
    """Every stage of one run, in order."""

    wahlperiode: int
    mode: str
    stages: list[StageReport] = field(default_factory=list)
    quarantined: int = 0

    def stage(self, name: str) -> StageReport:
        report = StageReport(name)
        self.stages.append(report)
        return report

    @property
    def ok(self) -> bool:
        """Every stage succeeded, optional ones included."""
        return all(stage.ok for stage in self.stages)

    @property
    def core_ok(self) -> bool:
        """Every core stage succeeded — the records themselves landed."""
        return all(stage.ok for stage in self.stages if not stage.optional)

    @property
    def outcome(self) -> str:
        """`success`, `degraded` (only optional stages failed) or `failure`."""
        if self.ok:
            return OUTCOME_SUCCESS
        return OUTCOME_DEGRADED if self.core_ok else OUTCOME_FAILURE

    def as_dict(self) -> dict[str, Any]:
        return {
            "mode": self.mode,
            "wahlperiode": self.wahlperiode,
            "outcome": self.outcome,
            "stages": [stage.as_dict() for stage in self.stages],
            "quarantined": self.quarantined,
        }

    def summary(self) -> str:
        lines = [f"{self.mode} WP{self.wahlperiode}:"]
        lines.extend(f"  {stage}" for stage in self.stages)
        if self.quarantined:
            lines.append(
                f"  quarantine: {self.quarantined} unresolved names held for a later sync (§7.3)"
            )
        return "\n".join(lines)


class Pipeline:
    """One run's clients, resolver and destination.

    A class rather than free functions threading six arguments: the DIP client
    heals its own API key across calls (§1.2) and the resolver is built once
    and consulted by every stage, so both are per-run state that the stages
    share rather than parameters they each re-derive.
    """

    def __init__(
        self,
        wahlperiode: int,
        *,
        settings: Settings | None = None,
        dry_run: bool = False,
        full: bool = False,
        dip: DIPClient | None = None,
        stammdaten: StammdatenClient | None = None,
        protocols: ProtocolClient | None = None,
        votes: VoteClient | None = None,
        profiles: MPProfileClient | None = None,
        abgeordnetenwatch: AbgeordnetenwatchClient | None = None,
        loader: ConvexLoader | None = None,
        state: SyncState | None = None,
    ) -> None:
        self.settings = settings or get_settings()
        self.wahlperiode = wahlperiode
        self.dry_run = dry_run
        #: Ignore the stored watermarks and fetch the period whole. What makes
        #: `backfill` mean "all of it" rather than "whatever a previous attempt
        #: did not already reach" — see `_window`.
        self.full = full
        self.state = state if state is not None else load_state(self.settings.state_path)
        #: When this run began — the ceiling every watermark it advances is
        #: clamped to (`SyncState.advance`). Fixed once rather than read per
        #: stage, because a stage finishing at 05:00 must not let a record
        #: stamped 04:30 by a clock that runs ahead pass for one already seen
        #: by a run that started at 04:00.
        self.started_at = datetime.now(UTC)

        self.dip = dip or DIPClient(
            self.settings.bundestag_api_key or None,
            base_url=self.settings.bundestag_api_base_url,
        )
        self.stammdaten = stammdaten or StammdatenClient()
        self.protocols = protocols or ProtocolClient()
        self.votes = votes or VoteClient()
        self.profiles = profiles or MPProfileClient()
        self.abgeordnetenwatch = abgeordnetenwatch or AbgeordnetenwatchClient()
        self.loader = loader or ConvexLoader(
            self.settings.require_convex_http_url(),
            self.settings.pipeline_api_key,
            dry_run=dry_run,
        )
        #: Built by `load_roster`; every other stage needs it.
        self.resolver: MPResolver | None = None
        #: The dump's `<VERSION>`, recorded by `load_roster` for the office
        #: stage's `source` column.
        self.stammdaten_version: str | None = None
        #: `dipVorgangId` → `{internal id: role}`, accumulated by the activity
        #: stage and posted by the motion stage — sponsorships are known before
        #: the motions they attach to are written.
        self._sponsorships: dict[str, dict[str, str | None]] = {}
        #: `(sitting, yes, no, abstain)` → `dipVorgangId`, accumulated by the
        #: referral stage and consumed by the vote stage. The same shape and the
        #: same reason as `_sponsorships` above: the ballot's procedure is known
        #: while `/vorgangsposition` streams past, and the sheets that need it
        #: are downloaded two stages later. See `transform.ballot_vorgang_index`
        #: for why the key is a tally — the two sources share no id at all.
        self._ballot_vorgaenge: dict[transform.BallotKey, str] = {}
        #: Ballot keys claimed by two different procedures across *any two*
        #: batches of the referral stream. Scoped per run rather than per batch,
        #: because `ballot_vorgang_index` sees only the batch it is called with
        #: — it will drop an intra-batch collision, but WP19's ~166 batches of
        #: 500 mean two positions with the same `(sitting, tally)` regularly
        #: land in different batches, and a naive `.update()` between them
        #: would silently overwrite. Once a key lands here it never leaves,
        #: because a third arrival cannot resolve the original two: an
        #: ambiguous join is not a join, and a wrong `dipVorgangId` would
        #: attach a member's §31 declaration to a vote they did not cast it on.
        self._ambiguous_ballot_keys: set[transform.BallotKey] = set()
        #: `(sitting, yes, no, abstain)` → what DIP says the chamber decided,
        #: from the same walk and under the same rule as `_ballot_vorgaenge`:
        #: a key that two batches disagree on lands in `_ambiguous_outcome_keys`
        #: and never comes back. A key whose *procedure* is ambiguous carries no
        #: outcome either — an outcome is only attached through an unambiguous
        #: link. See `transform.ballot_outcome_index`.
        self._ballot_outcomes: dict[transform.BallotKey, transform.BallotOutcome] = {}
        self._ambiguous_outcome_keys: set[transform.BallotKey] = set()
        #: Set by the first refused documented-outcomes write; later ones in
        #: this run are skipped. See `_dossier_write`.
        self._dossier_write_error: str | None = None

    def close(self) -> None:
        for client in (
            self.dip,
            self.stammdaten,
            self.protocols,
            self.votes,
            self.profiles,
            self.abgeordnetenwatch,
            self.loader,
        ):
            client.close()

    def __enter__(self) -> Pipeline:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    # -- stage 1: the roster ----------------------------------------------

    def load_roster(self, report: RunReport) -> MPResolver:
        """Stammdaten → the roster, the name index, and the internal ids.

        First, always, and not only because §11.1 says so: the resolver built
        here is what every later stage resolves names and ids against, and the
        Convex mutations reject any record naming an MP the roster does not
        have.

        The dump is re-downloaded every run (§7.3's mitigation) because there
        is no metadata endpoint to check first and the snapshot lags reality.
        `<VERSION>` is recorded so a refresh is visible in the log.
        """
        stage = report.stage("roster")
        dump = self.stammdaten.fetch()

        if dump.version and dump.version != self.state.stammdaten_version:
            stage.notes.append(
                f"Stammdaten version {self.state.stammdaten_version or '(none)'} → {dump.version}"
            )
            if self.state.stammdaten_version is not None:
                # A new dump can add a WP mandate for a member whose earlier
                # vote rows were resolved stale and silently dropped by Convex
                # before ENG-309 — rows that were never quarantined, so no
                # quarantine entry recovers to say so. A new dump is rare
                # (months apart), and a re-walk is ~one sheet per ballot.
                self.state.owe_vote_rewalk(self.wahlperiode)
                stage.notes.append(
                    "New Stammdaten — the votes stage re-walks every ballot of the period"
                )
        self.state.stammdaten_version = dump.version
        self.stammdaten_version = dump.version
        age = stammdaten_age_days(dump.version, self.started_at.date())
        if age is not None and age > STAMMDATEN_MAX_AGE_DAYS:
            # A warning, not a failure: the dump is the only roster there is,
            # and a stale one is still right about almost everyone. But it is
            # wrong about exactly the people whose offices change — the
            # override file (pipeline/government_offices.json) is what
            # covers that, and this is the prompt to check it is current.
            note = (
                f"⚠ Stammdaten dump is {age} days old (version {dump.version}); older than "
                f"{STAMMDATEN_MAX_AGE_DAYS} days. Office holders and mandate changes since then "
                "come only from pipeline/government_offices.json — check it is current"
            )
            logger.warning(note)
            stage.notes.append(note)

        resolver = MPResolver(dump, self.wahlperiode, quarantine=self.state.quarantine)
        self.resolver = resolver

        # Retry what a previous run could not resolve. An entry that resolves
        # now was a staleness artefact, and the rows behind it are re-posted by
        # this run's own stages.
        recovered = self.state.quarantine.clear_resolved(resolver)
        if recovered:
            stage.notes.append(
                f"{len(recovered)} previously unresolved names now match the roster (§7.3)"
            )
        if any(entry.source == "vote-sheet" for entry in recovered):
            # Recorded in the state, which is saved before the entry's removal
            # can be: the votes stage may fail, be killed, or not run at all.
            self.state.owe_vote_rewalk(self.wahlperiode)
            stage.notes.append(
                "A recovered name was quarantined from a vote sheet — the votes stage "
                "re-walks every ballot of the period to post the rows it dropped"
            )

        payloads = transform.roster_payloads(resolver)
        if not payloads:
            stage.notes.append(
                f"No Stammdaten mandates for WP{self.wahlperiode} — nothing else can be ingested"
            )
            return resolver
        stage.result = self.loader.upsert_mps(payloads)
        return resolver

    # -- stage 2: the DIP crosswalk ---------------------------------------

    def link_dip_persons(self, report: RunReport) -> None:
        """DIP `/person` → `dipPersonId` on the roster (§7.2).

        Fetched whole rather than incrementally even on a daily sync: the
        corpus is 5 623 records over 57 pages, the crosswalk must be complete
        before any activity can be attached, and a person amended since the
        last run is precisely the one whose name may now match.
        """
        stage = report.stage("dip-persons")
        resolver = self._require_resolver()

        persons = list(self.dip.iter_personen(self.wahlperiode))
        link = resolver.link_dip_persons(persons)
        stage.notes.append(f"{len(persons)} DIP persons: {link.summary()}")

        unlinked = resolver.unlinked_internal_ids()
        if unlinked:
            # Not an error. §6.1: DIP `/person` is not a roster, and an MP with
            # no DIP record simply has no DIP activities to attach — a visible
            # gap, which `listUnlinkedMPs` reads from the other side.
            stage.notes.append(f"{len(unlinked)} roster MPs still have no DIP person id")

        stage.result = self.loader.link_dip_persons(transform.dip_link_payloads(resolver))
        # The roster rows were written before the crosswalk resolved, so their
        # `dipPersonId` is still null. Re-posting them now is a patch, not a
        # second copy — every write here is an upsert on `(internalId, wp)`.
        self.loader.upsert_mps(transform.roster_payloads(resolver))

    # -- stage 3: enrichment ----------------------------------------------

    def load_enrichment(self, report: RunReport, *, full: bool = False) -> None:
        """Portraits, occupation, education and contact details onto the roster.

        Three sources at three different costs, which is why they are one stage
        rather than three:

        1. **Portraits** — the bundestag.de MP listing, ~54 requests of ~28 KB
           for all 639. Cheap enough to re-read every sync, and it is the only
           source of the photographer credit that the licence requires be shown
           beside the image (§6.5, `models.enrichment.MPPortrait`).
        2. **Occupation and education** — abgeordnetenwatch, ~19 requests for
           the whole filtered collection. The one external join that needs no
           name matching: `ext_id_bundestagsverwaltung` *is* the Stammdaten id.
        3. **Contact** — one ~280 KB biography page per MP. 639 of those is
           ~175 MB through a WAF that counts bytes (§2.6), so this is gated on
           `state.contact_is_stale` and a daily sync refreshes a thirtieth of
           the roster rather than all of it. That gate is scoped to *this*
           period (`state.contact_key`): the stamps are per mandate, so a
           historical backfill cannot report the current chamber as fresh.

        Everything is attached to the resolver rather than posted directly, and
        the roster is re-posted at the end. That is not an optimisation: the
        `mps` upsert is the write that carries these columns
        (`transform.mp_payload`), and it runs again on the next sync — so a
        separately-written `photoUrl` would survive exactly until then.

        The three sources arrive at different rates on purpose, and what makes
        that safe is that `mp_payload` **omits** a column this run did not
        resolve rather than sending it as null (see the ⚠ there). Without that,
        the cheap sources would blank the expensive one on every sync — which
        is what took every portrait and contact block in production to zero on
        2026-07-29.

        Placed after `link_dip_persons` for the same reason it re-posts: that
        stage already re-posts the roster to patch in the crosswalk, and going
        second means this run's roster rows carry both rather than the
        crosswalk alone.
        """
        stage = report.stage("enrichment")
        resolver = self._require_resolver()
        roster_size = len(resolver.internal_ids())

        # A listing that fails or reads as empty must not end the stage: the
        # occupation half below does not depend on it, and the roster post
        # omits the portrait columns of MPs with no portrait this run, so the
        # stored ones survive (`transform.mp_payload`). It fails the stage at
        # the end instead, so the run reports degraded rather than a quiet
        # "0 listed MPs" (ENG-327). Entries read before a failure are kept.
        profiles: list[MPProfileLink] = []
        listing_error: str | None = None
        try:
            for listed in self.profiles.iter_profiles():
                profiles.append(listed)
        except BundestagAPIError as error:
            logger.warning("MP listing failed: %s", error)
            listing_error = (
                f"MP portrait listing failed after {len(profiles)} MPs, "
                f"stored portraits kept: {error}"
            )
        matched, unmatched = transform.portrait_enrichment(profiles, resolver)
        resolver.attach_enrichment(matched)
        with_portrait = sum(1 for entry in matched if entry.portrait)
        stage.notes.append(
            f"{len(profiles)} listed MPs → {len(matched)} matched to the roster, "
            f"{with_portrait} with a credited portrait"
        )
        if unmatched:
            # Not an error, and specifically not a reason to fail the stage:
            # the listing is the Bundestag's own roster, so a name here that
            # resolves to nobody means the Stammdaten snapshot is behind
            # (§7.3). `portrait_enrichment` has quarantined each one, so the
            # retry this note describes is now something the code does rather
            # than something it asserts.
            stage.notes.append(
                f"{len(unmatched)} listed names match no roster MP and are quarantined for a "
                f"later sync — the Stammdaten snapshot is behind (§7.3): "
                f"{', '.join(sorted(unmatched)[:6])}" + (" …" if len(unmatched) > 6 else "")
            )

        # Fetched once and used twice. The rows carry both the enrichment
        # columns and the `politician.id` → Stammdaten-id bridge that the
        # mandate reconciliation below needs, and this collection is ~19
        # requests against a source that answers 429 under load — so paging it
        # a second time for the same bytes would be the one avoidable cost in
        # a stage that is otherwise all necessary ones.
        politician_rows = list(self.abgeordnetenwatch.iter_politicians())
        politicians = parse_politicians(politician_rows)
        occupations = transform.politician_enrichment(politicians, resolver)
        resolver.attach_enrichment(occupations)
        stage.notes.append(
            f"{len(politicians)} abgeordnetenwatch politicians carry a Stammdaten id → "
            f"{len(occupations)} roster MPs with occupation or education"
        )

        stage.notes.append(self._reconcile_mandates(resolver, politician_rows))

        stage.notes.append(self._load_contacts(profiles, resolver, full=full))

        # The write. Everything above only populated the resolver.
        stage.result = self.loader.upsert_mps(transform.roster_payloads(resolver))
        unenriched = resolver.unenriched_internal_ids()
        if unenriched:
            stage.notes.append(
                f"{len(unenriched)} of {roster_size} roster MPs have no enrichment at all — "
                "they retry on the next sync (§7.3)"
            )
        if listing_error:
            stage.error = listing_error

    def _reconcile_mandates(
        self, resolver: MPResolver, politician_rows: Sequence[dict[str, Any]]
    ) -> str:
        """Check the roster against abgeordnetenwatch's mandate list (§7.3).

        ⚠ **Read-only.** It writes no MP, and above all deletes none: MdB-
        Stammdaten is the roster (§6.1) and this is a community source. What it
        is uniquely good for is being *fresher* — the ZIP is a periodic snapshot
        that lags mid-term successions, and this endpoint publishes each one
        with a start date and a note naming who was replaced.

        So the output is a note an operator can act on: *these members are
        sitting and this deployment's roster does not have them, since this
        date*. Before this ran, the same fact surfaced weeks later as a vote row
        that failed to resolve, with nothing saying why.

        A period abgeordnetenwatch does not cover is not an error — its
        coverage starts at WP16 (§4.3) and Bundestrack backfills to WP14 — so
        that case returns a note rather than raising.
        """
        try:
            mandates = parse_mandates(
                self.abgeordnetenwatch.get_mandates(self.wahlperiode),
                politician_stammdaten_index(politician_rows),
            )
        except ValueError as error:
            # `_legislature` raises for a period this source does not cover.
            return f"No abgeordnetenwatch mandate list for WP{self.wahlperiode}: {error}"

        report = resolver.reconcile_mandates(mandates)
        note = report.summary()
        for gap in report.missing_from_roster[:6]:
            # The published note verbatim, because it names the predecessor and
            # the date — the two things that say how far behind the dump is.
            note += f"\n      ⚠ not on the roster: {gap.name} ({gap.start_date or 'no date'})"
            if gap.info:
                note += f" — {gap.info}"
        if len(report.missing_from_roster) > 6:
            note += f"\n      … and {len(report.missing_from_roster) - 6} more"
        return note

    def _load_contacts(
        self, profiles: Sequence[MPProfileLink], resolver: MPResolver, *, full: bool
    ) -> str:
        """Biography pages for the MPs whose contact block is missing or stale.

        The expensive half of the enrich stage, and the reason the stage has a
        `full` flag: a backfill wants all 639 pages, a daily sync wants the
        handful that have aged past `CONTACT_TTL`.

        One page failing is noted and stepped over rather than ending the
        stage. Its timestamp is not recorded, so the next sync retries it —
        the same rule `load_speeches` applies to an unreadable protocol.

        ⚠ **A page that parsed to nothing counts as a failure, not a success.**
        Every WP21 MP has a contact form — `form_url` alone makes a block
        non-empty, and 623 of 635 carried one when production was last measured
        — so an entirely empty result is this pipeline failing to read the page,
        not the Bundestag publishing nothing. Stamping it anyway is what made
        the 12 empty blocks permanent: marked fresh for `CONTACT_TTL`, they
        were never retried, and the stage reported them as pages successfully
        fetched. `MPContact.is_empty` is therefore the retry condition as well
        as a reporting one.
        """
        due: list[tuple[str, str]] = []
        fresh = 0
        for profile in profiles:
            name = normalise_printed_name(profile.printed_name)
            if name is None:
                continue
            internal = resolver.resolve_printed_name(name.nachname, name.vorname, name.particle)
            if internal is None:
                # Counted by the caller's "match no roster MP" note, not here:
                # an unmatched name has no contact block to be fresh or stale,
                # and folding it into the skipped count would report a name the
                # roster has never heard of as an MP whose page was up to date.
                # `portrait_enrichment` has already quarantined it (§7.3).
                continue
            if full or self.state.contact_is_stale(internal, self.wahlperiode):
                due.append((internal, profile.profile_url))
            else:
                fresh += 1

        fetched = 0
        empty = 0
        failed = 0
        for internal, url in due:
            try:
                contact = self.profiles.fetch_contact(url)
            except BundestagAPIError as error:
                failed += 1
                logger.warning("Contact page %s failed: %s", url, error)
                continue
            if contact.is_empty:
                # Not stamped, so the next sync retries it. See the ⚠ above:
                # every sitting member has at least a contact form, so nothing
                # parsed means the page was not read — a markup change, a
                # truncated response, a WAF body that answered 200.
                empty += 1
                logger.warning(
                    "Contact page %s parsed to an empty block — not stamping it, so the next "
                    "sync retries. Every sitting MP publishes at least a contact form, so this "
                    "is a page this pipeline failed to read rather than a member with none.",
                    url,
                )
                continue
            resolver.attach_enrichment([transform.contact_enrichment(internal, contact)])
            # Stamped for a block that parsed, however sparse: about half of MPs
            # list no constituency office, and re-reading 280 KB every sync to
            # rediscover that is the cost this gate exists to avoid. A form URL
            # and nothing else is a real, complete answer.
            self.state.record_contact_fetch(internal, self.wahlperiode)
            fetched += 1

        retrying = failed + empty
        note = f"contact: {fetched} biography pages fetched with published details" + (
            f", {retrying} published nothing or failed and retry next sync" if retrying else ""
        )
        return note + (f", {fresh} still fresh (<{CONTACT_TTL.days} days)" if fresh else "")

    # -- stage 4: committees ----------------------------------------------

    def load_committees(self, report: RunReport) -> None:
        """Committee seats, from the same dump as the roster.

        ⚠ Current period only, permanently. Stammdaten is the only
        machine-readable committee source in existence and it publishes
        committees for the current Wahlperiode alone (§6.3, §6.4) — so an
        empty result for an older period means *nothing was published*, and
        the note says so rather than leaving a zero to be misread.
        """
        stage = report.stage("committees")
        payloads = transform.committee_payloads(self._require_resolver())
        if not payloads:
            stage.notes.append(
                f"No committee data for WP{self.wahlperiode}. Stammdaten publishes committees "
                "for the current period only (§6.4) — this is absent data, not an idle chamber."
            )
            return
        stage.result = self.loader.upsert_committees(payloads)

    # -- stage 4a: government offices -------------------------------------

    def load_government_offices(self, report: RunReport) -> None:
        """Stammdaten offices merged with the override file → `governmentOffices`.

        ENG-367. The whole period is posted in one request and *replaces* what
        is stored, so a correction in the override file removes the stale row
        rather than living beside it. An empty list is not posted: it would
        say "nobody holds office", which for a period with no data is not what
        the sources say.

        ⚠ WP19/WP20 government offices are a documented gap: Stammdaten has no
        `Ministerium` entries before the current period, and DIP `/person`
        roles carry no dates. Only the Präsidium is covered there, from the
        override file.
        """
        stage = report.stage("government-offices")
        offices, merge = merge_offices(
            self._require_resolver(), self.wahlperiode, version=self.stammdaten_version
        )
        stage.notes.append(merge.summary())
        if merge.skipped_not_on_roster:
            stage.notes.append(
                "Override entries naming no roster MP: " + ", ".join(merge.skipped_not_on_roster)
            )
        if not offices:
            stage.notes.append(f"No offices known for WP{self.wahlperiode} — nothing posted")
            return
        if len(offices) > MAX_BATCH:
            # The route replaces the period whole, so a second chunk would
            # delete the first. A period has a few dozen offices; this is a
            # malformed list, not a large one.
            raise ConvexError(
                f"{len(offices)} offices for WP{self.wahlperiode} exceed one request "
                f"({MAX_BATCH}); the route replaces a period whole and cannot be chunked"
            )
        result = BatchResult("government offices")
        result.record(
            self.loader.post(
                "government-offices", {"wahlperiode": self.wahlperiode, "offices": offices}
            )
        )
        stage.result = result

    # -- stage 4a': documented absences -----------------------------------

    def load_mandate_absences(self, report: RunReport) -> None:
        """The reviewed absence file → `mandateAbsences`, the period replaced.

        Shaped like `load_government_offices`, with one difference: an empty
        list *is* posted. The file is the only source, so an entry removed
        from it must leave the site, and an empty file says exactly that.
        """
        stage = report.stage("mandate-absences")
        absences, merge = absence_payloads(self._require_resolver(), self.wahlperiode)
        stage.notes.append(merge.summary())
        if merge.skipped_not_on_roster:
            stage.notes.append(
                "Absence entries naming no roster MP: " + ", ".join(merge.skipped_not_on_roster)
            )
        if len(absences) > MAX_BATCH:  # pragma: no cover - a handful per period
            raise ConvexError(
                f"{len(absences)} absences for WP{self.wahlperiode} exceed one request"
            )
        result = BatchResult("mandate absences")
        result.record(
            self.loader.post(
                "mandate-absences", {"wahlperiode": self.wahlperiode, "absences": absences}
            )
        )
        stage.result = result

    # -- stage 4b: committee referrals -------------------------------------

    def load_committee_referrals(self, report: RunReport, *, since: str | None) -> None:
        """DIP `/vorgangsposition` → which committees each bill was referred to.

        ⚠ **A separate claim from `load_committees` above, not a backfill of
        it.** A referral names a committee and a document and no person, so it
        cannot recover the committee *membership* that §6.4 says was never
        published for WP14–20. The two write different tables on purpose; see
        webapp/convex/committeeReferrals.ts.

        Streamed in batches like the activities: WP19 alone is 82 855 positions,
        and under a tenth of them refer anything, so collecting the corpus to
        keep 8 % of it is the whole period in memory for nothing.

        **It also builds the ballot → Vorgang index**, from the same pass. Every
        named vote is a `Vorgangsposition` too, so the steps this walk already
        reads carry both facts, and a second sweep of the same 23 800-82 900
        records through the WAF would buy nothing (§2.6). See
        `transform.ballot_vorgang_index` for the join, and `load_votes`, which
        consumes it.
        """
        stage = report.stage("committee-referrals")
        since = self._window(STREAM_REFERRALS, since)
        result = BatchResult("committee referrals")
        dossier_events = BatchResult("dossier events")
        positions = 0
        named = 0
        seen: list[datetime] = []

        for batch in _batched(
            self.dip.iter_vorgangspositionen(self.wahlperiode, updated_since=since), STREAM_BATCH
        ):
            positions += len(batch)
            seen.extend(p.aktualisiert for p in batch)
            payloads = list(
                transform.committee_referral_payloads(batch, wahlperiode=self.wahlperiode)
            )
            if payloads:
                result.merge(self.loader.upsert_committee_referrals(payloads))

            # The covered dossiers' dated outcome events ride the same walk
            # (ENG-371) — a decision is a `Vorgangsposition` too, so a second
            # pass through the WAF would buy nothing (§2.6).
            event_payloads = list(
                transform.dossier_event_payloads(batch, wahlperiode=self.wahlperiode)
            )
            if event_payloads:
                written = self._dossier_write(
                    stage, self.loader.upsert_dossier_events, event_payloads
                )
                if written:
                    dossier_events.merge(written)

            # Accumulated as the steps stream past rather than by keeping them:
            # only the `(sitting, tally) → Vorgang` entry is wanted, and holding
            # 82 855 models to re-read one stage later is the period in memory.
            #
            # ⚠ Merged one key at a time rather than by `.update()`, because a
            # blanket update cannot see a collision the *next* batch introduces
            # against an entry the previous one left behind — and WP19 is
            # ~166 batches, so cross-batch collisions are the rule for any
            # `(sitting, tally)` shared by more than one procedure. The
            # invariant `ballot_vorgang_index`'s docstring commits to — an
            # ambiguous join is not a join — has to hold at the run level, not
            # only the batch level. See M1 in
            # `/tmp/review-source-backed-ingestion-gaps.md`.
            found = transform.ballot_vorgang_index(batch)
            named += len(found)
            for key, vorgang_id in found.items():
                if key in self._ambiguous_ballot_keys:
                    continue
                existing = self._ballot_vorgaenge.get(key)
                if existing is not None and existing != vorgang_id:
                    logger.warning(
                        "Ballot key %s claimed by procedures %s and %s across "
                        "batches — dropping the join",
                        key,
                        existing,
                        vorgang_id,
                    )
                    self._ballot_vorgaenge.pop(key, None)
                    self._ambiguous_ballot_keys.add(key)
                    continue
                self._ballot_vorgaenge[key] = vorgang_id

            for key, outcome in transform.ballot_outcome_index(batch).items():
                if key in self._ambiguous_outcome_keys:
                    continue
                existing_outcome = self._ballot_outcomes.get(key)
                if existing_outcome is not None and existing_outcome != outcome:
                    logger.warning(
                        "Ballot key %s carries outcomes %r and %r across batches — "
                        "dropping the outcome",
                        key,
                        existing_outcome.result,
                        outcome.result,
                    )
                    self._ballot_outcomes.pop(key, None)
                    self._ambiguous_outcome_keys.add(key)
                    continue
                self._ballot_outcomes[key] = outcome

        # An outcome rides the procedure link: a key whose procedure turned out
        # ambiguous (in any batch, including one after the outcome arrived)
        # names no single decision, so it has no outcome to show.
        for key in self._ambiguous_ballot_keys:
            self._ballot_outcomes.pop(key, None)

        stage.result = result
        stage.notes.append(
            f"{positions} procedure steps scanned. A referral is a fact about a bill, not "
            "about any member — it is not committee membership (§6.4)"
        )
        stage.notes.append(
            f"{named} named-vote steps indexed by (sitting, tally) for the ballot join"
        )
        stage.notes.append(str(dossier_events))
        self.state.advance(self.wahlperiode, STREAM_REFERRALS, seen, ceiling=self.started_at)

    # -- stage 5: activities ----------------------------------------------

    def load_activities(self, report: RunReport, *, since: str | None) -> None:
        """DIP `/aktivitaet` → activities, questions, sponsorships and the feed.

        The backbone (§3.5): one record per MP per action, carrying `person_id`,
        so it is the only DIP source needing no name matching. A WP21 backfill
        is 80 537 records over ~806 pages, which at §2.6's pacing is a decision
        rather than a detail — hence streaming in batches rather than
        collecting the lot before the first write.

        Sponsorships are derived here rather than from `autoren_anzeige`, which
        DIP caps at four entries (§3.4). They are posted by `load_motions`,
        after the motions they attach to exist.

        §31 vote explanations ride this stream too, rather than getting a fetch
        of their own: they *are* activities — `aktivitaetsart = "Schriftliche
        Erklärung gem. § 31 Geschäftsordnung BT"` — so a second pass would be
        the same 806 pages through the WAF for records this one has already
        read.
        """
        stage = report.stage("activities")
        since = self._window(STREAM_ACTIVITIES, since)
        resolver = self._require_resolver()
        result = BatchResult("activities")
        questions = BatchResult("questions")
        events = BatchResult("feed events")
        explanations = BatchResult("vote explanations")
        roles = BatchResult("dossier roles")
        seen: list[datetime] = []
        # Activities *received* from DIP, before the roster crosswalk skips
        # any. Counted separately from `result.written` because the drift
        # check reads what the stream carried — dry-run and quarantined rows
        # never reach `result.written` but they were still activities the
        # source published, and the drift is about the stream.
        activities_seen = 0
        explanations_seen = 0

        for batch in _batched(
            self.dip.iter_aktivitaeten(self.wahlperiode, updated_since=since), STREAM_BATCH
        ):
            activities_seen += len(batch)
            seen.extend(a.aktualisiert for a in batch)
            # Sponsorships are accumulated as they stream past, not by keeping
            # the activities: 80 537 models held to be re-read one stage later
            # is the whole backfill in memory at once, and only the
            # `(Vorgang, MP, role)` triple is needed.
            self._collect_sponsorships(batch, resolver)

            payloads = list(transform.activity_payloads(batch, resolver))
            result.skipped += len(batch) - len(payloads)
            if payloads:
                result.merge(self.loader.upsert_activities(payloads))

            question_payloads = list(transform.question_payloads(batch, resolver))
            if question_payloads:
                questions.merge(self.loader.upsert_questions(question_payloads))

            event_payloads = list(transform.activity_event_payloads(batch, resolver))
            if event_payloads:
                events.merge(self.loader.add_activity_events(event_payloads))

            explanation_payloads = list(transform.vote_explanation_payloads(batch, resolver))
            explanations_seen += len(explanation_payloads)
            if explanation_payloads:
                explanations.merge(self.loader.upsert_vote_explanations(explanation_payloads))

            role_payloads = list(transform.dossier_role_payloads(batch, resolver))
            if role_payloads:
                written = self._dossier_write(
                    stage, self.loader.upsert_dossier_roles, role_payloads
                )
                if written:
                    roles.merge(written)

        stage.result = result
        stage.notes.append(str(questions))
        stage.notes.append(str(events))
        stage.notes.append(str(explanations))
        stage.notes.append(str(roles))
        if result.skipped:
            stage.notes.append(
                f"{result.skipped} activities name a DIP person with no roster match — "
                "they attach on a later sync once the crosswalk resolves (§7.2)"
            )
        # A substantial activity stream that yields zero §31 declarations is the
        # exact drift GAP-018 was written to catch — every §31 declaration in
        # DIP's history has been an `/aktivitaet`, so a stream of `N` activities
        # with zero declarations means either the predicate stopped matching
        # (DIP renamed the kind, as it has already done once — §5.1) or a
        # source integration silently regressed. Fires on 2 000 rather than
        # 100 because incremental syncs legitimately return a handful of
        # activities with no declarations among them; the base rate is roughly
        # 2–3 % of activities but variance is high per sitting. Reads the
        # *seen* counts, not `result.written`, because dry runs and quarantined
        # rows never reach the loader — but the drift is about what the source
        # published, not what Convex ended up storing. See L2 in
        # `/tmp/review-source-backed-ingestion-gaps.md`.
        if activities_seen >= EXPLANATION_DRIFT_THRESHOLD and explanations_seen == 0:
            note = (
                f"⚠ {activities_seen} activities scanned with 0 §31 declarations. "
                "The base rate is 2–3 % of the stream — check `is_vote_explanation` "
                "against a fresh page of `aktivitaetsart` (docs/api-research.md §5.1)"
            )
            logger.warning(note)
            stage.notes.append(note)
        self.state.advance(
            self.wahlperiode,
            STREAM_ACTIVITIES,
            seen,
            ceiling=self.started_at,
        )

    def load_bundesrat_activities(self, report: RunReport, *, since: str | None) -> None:
        """DIP `/aktivitaet?f.zuordnung=BR` → Bundesrat rows in `activities`.

        ENG-366. Kept only where the speaker resolves to a Bundestag MP — in
        WP21, 87 of 926 records, for 35 MPs, all federal office holders
        speaking for the government. Stored with `chamber: "BR"` and fed to
        the timeline as `activity` events under `BUNDESRAT_REFERENCE`, so
        neither the score nor the "speeches" filter reads them as Bundestag
        speaking.

        Deliberately *not* folded into `load_activities`: a separate query
        with its own watermark (`STREAM_BUNDESRAT`), and none of the
        Bundestag-only derivations — questions, sponsorships, §31
        declarations — apply to Bundesrat records.
        """
        stage = report.stage("bundesrat-activities")
        since = self._window(STREAM_BUNDESRAT, since)
        resolver = self._require_resolver()
        result = BatchResult("Bundesrat activities")
        events = BatchResult("feed events")
        seen: list[datetime] = []
        received = 0
        stream = self.dip.iter_aktivitaeten(
            self.wahlperiode, updated_since=since, **{"f.zuordnung": ZUORDNUNG_BR}
        )
        for batch in _batched(stream, STREAM_BATCH):
            received += len(batch)
            seen.extend(a.aktualisiert for a in batch)
            payloads = list(
                transform.activity_payloads(batch, resolver, chamber=transform.CHAMBER_BR)
            )
            if payloads:
                result.merge(self.loader.upsert_activities(payloads))
            event_payloads = list(
                transform.activity_event_payloads(batch, resolver, chamber=transform.CHAMBER_BR)
            )
            if event_payloads:
                events.merge(self.loader.add_activity_events(event_payloads))
        stage.result = result
        stage.notes.append(
            f"{received} Bundesrat records, {result.written} by Bundestag members "
            "(the rest are Länder members and are not stored)"
        )
        stage.notes.append(str(events))
        self.state.advance(self.wahlperiode, STREAM_BUNDESRAT, seen, ceiling=self.started_at)

    def _collect_sponsorships(self, batch: Sequence[Aktivitaet], resolver: MPResolver) -> None:
        """Fold a batch of activities into the pending sponsorship map.

        Authorship comes from `/aktivitaet` — one record per MP per document —
        because DIP caps `autoren_anzeige` at four entries with the real total
        in `autoren_anzahl` (§3.4), so authorship computed from the paper
        systematically under-counts.
        """
        for group in transform.motion_sponsor_payloads(
            batch, resolver, wahlperiode=self.wahlperiode
        ):
            pending = self._sponsorships.setdefault(group["dipVorgangId"], {})
            for sponsor in group["sponsors"]:
                pending.setdefault(sponsor["mpInternalId"], sponsor["role"])

    # -- stage 6: motions --------------------------------------------------

    def load_motions(self, report: RunReport, *, since: str | None) -> None:
        """DIP `/vorgang` and `/drucksache` → motions, then their sponsors.

        Both sources, deduplicated on the Vorgang: a Kleine Anfrage and the
        government's answer share one procedure, and Convex keys a motion on
        `dipVorgangId` first — so posting both without merging would leave one
        row titled with the answer. See `transform.dedupe_motions`.
        """
        stage = report.stage("motions")
        since = self._window(STREAM_MOTIONS, since)
        payloads: list[dict[str, Any]] = []
        seen: list[datetime] = []

        dossiers: list[dict[str, Any]] = []
        promulgations: list[dict[str, Any]] = []
        for vorgang in self.dip.iter_vorgaenge(self.wahlperiode, updated_since=since):
            seen.append(vorgang.aktualisiert)
            # Before the `datum` check below: a dossier's status and gazette
            # entry are worth keeping whether or not DIP dated the procedure
            # (ENG-371), and the documented-outcomes rows need no date of it.
            dossier = transform.dossier_payload(vorgang)
            if dossier is not None:
                dossiers.append(dossier)
                promulgations.extend(transform.promulgation_event_payloads(vorgang))
            if vorgang.datum is None:
                # No date, and the schema requires one. Skipped rather than
                # backdated: a motion filed under a guessed date sorts into the
                # wrong month of an MP's contribution graph.
                continue
            payloads.append(transform.motion_from_vorgang(vorgang))

        for drucksache in self.dip.iter_drucksachen(self.wahlperiode, updated_since=since):
            seen.append(drucksache.aktualisiert)
            payloads.append(transform.motion_from_drucksache(drucksache))

        motions = transform.dedupe_motions(payloads)
        if motions:
            stage.result = self.loader.upsert_motions(motions)
            stage.notes.append(f"{len(payloads)} records deduplicated to {len(motions)} motions")
        for written in (
            self._dossier_write(stage, self.loader.upsert_dossiers, dossiers),
            self._dossier_write(stage, self.loader.upsert_dossier_events, promulgations),
        ):
            if written:
                stage.notes.append(str(written))

        # Only for motions this run actually wrote: `upsertMotionSponsors`
        # throws when the motion is absent, and an activity can reference a
        # procedure from a period this run did not fetch.
        known = {m["dipVorgangId"] for m in motions if m.get("dipVorgangId")}
        attachable = [
            {
                "dipVorgangId": vorgang_id,
                "dipDrucksacheId": None,
                "wahlperiode": self.wahlperiode,
                "sponsors": [
                    {"mpInternalId": internal, "role": role} for internal, role in sponsors.items()
                ],
            }
            for vorgang_id, sponsors in self._sponsorships.items()
            if vorgang_id in known
        ]
        if attachable:
            stage.notes.append(str(self.loader.upsert_motion_sponsors(attachable)))
        deferred = len(self._sponsorships) - len(attachable)
        if deferred:
            stage.notes.append(
                f"{deferred} motions' sponsorships reference a procedure outside this run — "
                "they attach when that motion is next fetched"
            )
        self.state.advance(self.wahlperiode, STREAM_MOTIONS, seen, ceiling=self.started_at)

    # -- stage 7: speeches -------------------------------------------------

    def load_speeches(self, report: RunReport, *, since: str | None, force: bool = False) -> None:
        """Protocol XML → speech segments and the feed's speech events.

        The protocol *metadata* endpoint is the index — there is no directory
        listing on the document server (§5.2) — and each record carries
        `fundstelle.xml_url` plus an undocumented `xml_hash`. The hash gates
        the ~1.2 MB download: re-fetching an unchanged sitting costs bytes, and
        the WAF counts bytes as well as requests (§2.6).

        `force` ignores the hash and re-ingests every protocol in the window.
        It exists for a *parser* change rather than a source change — the
        Fragestunde turns and annex tags of ENG-362/364 are new rows in
        unchanged XML, which the hash gate would otherwise skip forever. See
        `reingest_protocols`.

        After the window, the protocols recorded as provisional (ENG-365) are
        handled in two steps. First, any past `PROVISIONAL_GRACE` are marked
        abandoned and named once in the report. Then the rest are re-read by
        id, whether or not the window listed them. See `_recheck_provisional`
        for why this is a bounded insurance check rather than a recovery path.

        ⚠ Never `/plenarprotokoll-text`: its `text` is one flat string per
        sitting, and regex-segmenting it inflates word counts by +53.6 % and
        misses 35 speakers (§5.1).
        """
        stage = report.stage("speeches")
        since = self._window(STREAM_PROTOCOLS, since)
        if self.wahlperiode < FIRST_XML_WAHLPERIODE:
            stage.notes.append(
                f"No protocol XML for WP{self.wahlperiode}; XML starts at "
                f"WP{FIRST_XML_WAHLPERIODE} (§5.2). Speeches are unavailable for this period."
            )
            return

        resolver = self._require_resolver()
        result = BatchResult("speech segments")
        events = BatchResult("feed events")
        seen: list[datetime] = []
        skipped_unchanged = 0
        visited: set[str] = set()

        for protocol_meta in self.dip.iter_plenarprotokolle(self.wahlperiode, updated_since=since):
            seen.append(protocol_meta.aktualisiert)
            visited.add(protocol_meta.id)
            if not protocol_meta.xml_url:
                # Bundesrat rows have no XML at all, which is one of the
                # reasons every protocol query passes `f.zuordnung=BT` (§5.1).
                continue
            if not force and self._protocol_unchanged(protocol_meta):
                skipped_unchanged += 1
                continue
            self._ingest_protocol(protocol_meta, resolver, stage, result, events)

        self._abandon_expired_provisional(stage)
        self._recheck_provisional(resolver, stage, result, events, skip=visited)

        stage.result = result
        stage.notes.append(str(events))
        if skipped_unchanged:
            stage.notes.append(f"{skipped_unchanged} protocols unchanged since the last sync")
        waiting = [
            self.state.provisional_protocols[pid].dokumentnummer
            for pid in self.state.provisional_ids(self.wahlperiode)
        ]
        if waiting:
            stage.notes.append(
                f"{len(waiting)} provisional protocols re-checked for a final XML: "
                + ", ".join(waiting)
            )
        self.state.advance(self.wahlperiode, STREAM_PROTOCOLS, seen, ceiling=self.started_at)

    def _ingest_protocol(
        self,
        protocol_meta: Plenarprotokoll,
        resolver: MPResolver,
        stage: StageReport,
        result: BatchResult,
        events: BatchResult,
    ) -> None:
        """Fetch, parse and write one sitting, replacing its stored speech set.

        The sitting is pruned to exactly this parse after the upsert, on every
        ingest rather than only on a known revision: a re-parse renumbers
        `speechIndex` whenever segments are added before others — which is what
        ingesting the Fragestunde turns does to every sitting that has them —
        and the rows left at stale indices would otherwise keep counting.
        """
        url = protocol_meta.xml_url
        if not url:
            return
        try:
            protocol = self.protocols.fetch(url)
        except (BundestagAPIError, ValueError) as error:
            # One unreadable sitting does not end the run; the rest of the
            # period is still worth having, and the next sync retries it
            # because its hash was never recorded. ValueError also covers
            # malformed fields (e.g. an unparseable sitzung-datum) raised
            # while parsing an otherwise-fetched document.
            stage.notes.append(f"{protocol_meta.dokumentnummer}: {error}")
            return

        payloads = transform.speech_payloads(protocol, resolver, protocol_id=protocol_meta.id)
        if not payloads:
            return
        # A protocol whose hash we already hold, arriving with a different
        # one, is a *revision* of a sitting already ingested (ENG-310) —
        # DIP amends protocols after publication. Its segments re-upsert
        # in place on the natural key; segments the revision dropped are
        # pruned below, and the revision is named in the report.
        known = self.state.protocol_hash(protocol_meta.id)
        revised = known is not None and known != protocol_meta.xml_hash
        batch = self.loader.upsert_speeches(payloads)
        result.merge(batch)
        events.merge(
            self.loader.add_activity_events(
                transform.speech_event_payloads(payloads, sitting_title=protocol_meta.titel)
            )
        )
        pruned = self.loader.prune_sitting_speeches(
            protocol.wahlperiode, protocol.sitzungnr, payloads
        )
        if revised:
            note = (
                f"{protocol_meta.dokumentnummer} revised (aktualisiert "
                f"{protocol_meta.aktualisiert.isoformat()}): {batch.written} segments "
                f"re-upserted, {int(pruned.get('deleted', 0))} removed, "
                f"{int(pruned.get('deletedEvents', 0))} feed events removed"
            )
            stage.notes.append(note)
            logger.info(note)
        self._record_protocol_hash(protocol_meta)
        self._record_provisional(protocol_meta, protocol, stage)

    def _record_provisional(
        self, meta: Plenarprotokoll, protocol: Protocol, stage: StageReport
    ) -> None:
        """Track a provisional XML until its final version is ingested (ENG-365)."""
        if protocol.provisional:
            self.state.record_provisional(
                meta.id,
                wahlperiode=self.wahlperiode,
                dokumentnummer=meta.dokumentnummer,
                final_expected=(
                    protocol.final_expected.isoformat() if protocol.final_expected else None
                ),
                recorded_on=self.started_at.date().isoformat(),
            )
        elif self.state.settle_provisional(meta.id):
            note = f"{meta.dokumentnummer}: final protocol replaced the provisional one"
            stage.notes.append(note)
            logger.info(note)

    def _recheck_provisional(
        self,
        resolver: MPResolver,
        stage: StageReport,
        result: BatchResult,
        events: BatchResult,
        *,
        skip: set[str],
    ) -> None:
        """Re-read each waiting provisional protocol's DIP record, re-ingesting on a new hash.

        This is an insurance check, not a recovery path. The closing line
        promises a final version by a date. As measured on 2026-12-07, that
        version is published only as PDF and the XML is never replaced (see
        `PROVISIONAL_GRACE`). So the annex speeches a provisional XML lacks are
        not expected to arrive this way. The check runs only until the grace
        period ends, in case the source ever does replace one.

        One metadata request per waiting sitting, sequentially through the
        shared pacer. The XML is only downloaded when the hash moved, which is
        the ENG-310 gate unchanged.

        `skip` is the protocols the window has already handled this run.
        """
        for protocol_id in self.state.provisional_ids(self.wahlperiode):
            if protocol_id in skip:
                continue
            try:
                meta = self.dip.get_plenarprotokoll(protocol_id)
            except BundestagAPIError as error:
                stage.notes.append(f"provisional protocol {protocol_id}: {error}")
                continue
            if self._protocol_unchanged(meta):
                continue
            self._ingest_protocol(meta, resolver, stage, result, events)

    def _abandon_expired_provisional(self, stage: StageReport) -> None:
        """Stop re-checking provisional protocols past their grace period (ENG-365).

        Each one is named once, when it expires. Its annex speeches (zu
        Protokoll gegebene Reden, §31 statements) are missing from the
        speeches table and are not coming from the XML. DIP's `Rede (zu
        Protokoll gegeben)` activities still record that the MP submitted
        one, but not its text.
        """
        expired = self.state.abandon_expired_provisional(self.wahlperiode, self.started_at.date())
        if not expired:
            return
        names = [self.state.provisional_protocols[pid].dokumentnummer for pid in expired]
        note = (
            f"{len(names)} provisional protocols past their promised date with no final "
            f"XML; annex speeches stay missing, no longer re-checked: " + ", ".join(names)
        )
        stage.notes.append(note)
        logger.warning(note)

    # -- stage 8: votes ----------------------------------------------------

    def load_votes(
        self,
        report: RunReport,
        *,
        incremental: bool,
        stop_after_unchanged: int | None = UNCHANGED_BALLOTS_BEFORE_STOP,
    ) -> None:
        """Named-vote XLSX sheets → ballots and per-MP votes.

        The only source that records **absences** (§4.2), which is what makes
        it authoritative over the protocol XML's name lists and over
        abgeordnetenwatch.

        The listing ignores every date parameter tried in research (§4.1), so
        an incremental sync cannot ask the server for "ballots since X". It
        pages from the newest and stops at the first ballot it has already
        stored — which is why `incremental` exists rather than a `since`.

        **A stored ballot can come back under a new URL** (ENG-304): the
        Bundestag re-publishes a workbook as a new blob and the old one 404s.
        So an incremental run compares each listing link against the URLs
        Convex stored (`votes/sources`) *before* downloading anything. A known
        URL is an unchanged ballot and costs nothing; an unknown URL is
        downloaded, and if its sheet's key is already stored it is a
        replacement and is re-ingested — sheet, records and events, all
        upserts on natural keys. The run stops after `stop_after_unchanged`
        consecutive known URLs rather than at the first one; None walks the
        whole listing, which is what `repair_vote_sources` passes.

        When the stored URLs cannot be read (a dry run, or a deployment
        without the route yet) it falls back to stopping at the first stored
        key, which is what it did before.

        Rows whose name does not resolve are quarantined by the resolver, not
        dropped (§7.3): a dropped vote row is a vote that silently never
        happened, and it is unrecoverable from any other source.
        """
        stage = report.stage("votes")
        resolver = self._require_resolver()
        rewalk = self.state.vote_rewalk_owed(self.wahlperiode)
        if incremental and rewalk:
            # A quarantined vote-sheet name resolves now, or the dump changed
            # (see `load_roster`). Its rows are in ballots already stored, which
            # both early stops below — known URL, known key — would never reach
            # (ENG-309). The cost is a download of every sheet in the period.
            stage.notes.append(
                "A re-walk is owed (recovered name or new Stammdaten) — walking every "
                "ballot of the period"
            )
            incremental = False
        fetch_failures = 0
        sheets = BatchResult("ballots")
        records = BatchResult("vote records")
        events = BatchResult("feed events")
        skipped_pdf_only = 0
        skipped_out_of_period = 0
        seen_keys = set(self.state.ingested_ballots(self.wahlperiode))
        window = resolver.dump.wahlperiode_window(self.wahlperiode)
        stored = self._stored_vote_sources(stage) if incremental else None
        #: Keys this run has already settled, newest listing entry first — so a
        #: listing that shows a ballot's old *and* new workbook keeps the newer
        #: one rather than re-ingesting the two alternately, run after run.
        settled: set[str] = set()
        unchanged_streak = 0
        replaced: list[str] = []

        for link in self.votes.iter_vote_links():
            if not link.has_data_sheet:
                # Machine-readable sheets reach back to roughly WP17; older
                # entries are PDF-only (§4.1). A coverage boundary, not a
                # failure — and counted so the boundary stays visible.
                skipped_pdf_only += 1
                continue
            if stored is not None and _before_period(link.date, window):
                # Newest-first, so every later entry predates the period too.
                # Without this a period with fewer stored ballots than the
                # unchanged-streak bound would page the whole listing daily.
                stage.notes.append("Reached ballots older than the period — stopping")
                break
            if _outside_period(link.date, window):
                # The listing is every ballot since 1949 and carries no period
                # filter, so without this a WP18 backfill downloads ~500 sheets
                # of ~200 KB to keep the handful that match. The sheet's own
                # `Wahlperiode` column stays the authority below — this only
                # declines to pay for a download whose date already says it
                # cannot be ours.
                skipped_out_of_period += 1
                continue
            if stored is not None and link.xlsx_url in stored.by_url:
                # Already ingested from this exact workbook: nothing to download.
                settled.add(stored.by_url[link.xlsx_url])
                unchanged_streak += 1
                if stop_after_unchanged is not None and unchanged_streak >= stop_after_unchanged:
                    stage.notes.append(
                        f"{unchanged_streak} consecutive ballots unchanged since they were "
                        "ingested — stopping"
                    )
                    break
                continue
            try:
                sheet = self.votes.fetch_sheet(link)
            except BundestagAPIError as error:
                stage.notes.append(f"{link.title}: {error}")
                fetch_failures += 1
                continue
            if sheet.wahlperiode != self.wahlperiode:
                continue

            key = _ballot_key(sheet)
            if stored is None and incremental and key in seen_keys:
                # No stored URLs to compare against, so the old rule: the
                # listing is newest-first, and the first already-stored ballot
                # means everything after it is stored too.
                stage.notes.append(f"Reached an already-ingested ballot ({key}) — stopping")
                break
            if key in settled:
                # An older listing entry for a ballot a newer one already
                # settled this run — a superseded workbook still listed.
                continue
            if stored is not None and key in stored.by_key:
                replaced.append(f"{key}: {stored.by_key[key]} → {link.xlsx_url}")

            unchanged_streak = 0
            settled.add(key)
            self._ingest_ballot(sheet, link, resolver, sheets, records, events)
            seen_keys.add(key)
            self.state.record_ballot(self.wahlperiode, key)

        if rewalk and not incremental:
            # Reached only when the walk ran to the end of the listing: a
            # non-incremental walk has no early stop, and an exception leaves
            # the marker for the next run. A sheet that failed to download may
            # be the one holding the recovered rows, so that keeps it too.
            if fetch_failures:
                stage.notes.append(
                    f"{fetch_failures} sheet(s) failed to download — the re-walk stays owed"
                )
            else:
                self.state.settle_vote_rewalk(self.wahlperiode)
        stage.result = records
        stage.notes.append(str(sheets))
        stage.notes.append(str(events))
        if records.skipped:
            # The visible half of the quarantine: these rows are printed on a
            # published sheet and are not in Convex, so the ballot page will
            # show fewer member rows than the official tally (ENG-309).
            held = sorted(
                {
                    f"{entry.vorname} {entry.nachname} ({entry.reason})"
                    for entry in self.state.quarantine.for_source("vote-sheet")
                    if entry.wahlperiode == self.wahlperiode
                }
            )
            stage.notes.append(
                f"{records.skipped} vote rows resolve to no WP{self.wahlperiode} mandate and "
                f"were quarantined, not posted (§7.3): {', '.join(held)}"
            )
        if replaced:
            stage.notes.append(
                f"{len(replaced)} ballot(s) re-published under a new URL and re-ingested: "
                + "; ".join(replaced)
            )
        if skipped_pdf_only:
            stage.notes.append(
                f"{skipped_pdf_only} ballots are PDF-only (pre-~2012, §4.1) and have no data sheet"
            )
        if skipped_out_of_period:
            stage.notes.append(
                f"{skipped_out_of_period} ballots are dated outside WP{self.wahlperiode} "
                "and were not downloaded"
            )

    def _stored_vote_sources(self, stage: StageReport) -> _StoredVoteSources | None:
        """The period's stored ballot URLs, or None when they cannot be read.

        None sends `load_votes` back to the key-based early stop. A failure to
        read is a note, not a stage error: the run can still ingest new
        ballots, it just cannot notice a replaced one this time.
        """
        try:
            rows = self.loader.vote_sheet_sources(self.wahlperiode)
        except ConvexError as error:
            stage.notes.append(
                f"Could not read stored ballot URLs ({error}) — replaced sheets not checked"
            )
            return None
        if rows is None:
            return None
        return _StoredVoteSources.from_rows(self.wahlperiode, rows)

    def _ingest_ballot(
        self,
        sheet: VoteSheet,
        link: VoteSheetLink,
        resolver: MPResolver,
        sheets: BatchResult,
        records: BatchResult,
        events: BatchResult,
    ) -> None:
        """One ballot: the sheet, then its records, then the feed events.

        In that order because `upsertVoteRecords` throws when the sheet is
        absent — a record whose ballot is unknown has nothing to be a record
        *of*, and Convex refuses to insert a placeholder that would then have
        no published tally to check against.
        """
        title = link.title or sheet.title or f"Namentliche Abstimmung {_ballot_key(sheet)}"
        sheets.record(
            _as_batch(
                self.loader.upsert_vote_sheet(
                    transform.vote_sheet_payload(
                        sheet,
                        title=title,
                        sheet_date=link.date,
                        # Built by the referral stage from the same
                        # `/vorgangsposition` pass. None when that stage did not
                        # run, or when this ballot is one of the ~6 % DIP files
                        # under a different sitting or tally — both mean "no
                        # procedure", which is what the column stores.
                        dip_vorgang_id=self._ballot_vorgaenge.get(transform.ballot_key(sheet)),
                        # The outcome, from the same join. None — and so no
                        # `result` in the payload at all — when unresolved,
                        # which keeps whatever an earlier run stored.
                        outcome=self.ballot_outcome(sheet),
                    )
                )
            )
        )
        payload = transform.vote_record_payloads(sheet, resolver)
        posted = self.loader.upsert_vote_records(payload)
        posted.skipped += len(sheet.records) - len(payload["records"])
        records.merge(posted)
        events.merge(
            self.loader.add_activity_events(
                transform.vote_event_payloads(sheet, resolver, title=title)
            )
        )

    def ballot_outcome(self, sheet: VoteSheet) -> transform.BallotOutcome | None:
        """This run's DIP outcome for one parsed ballot, or None if unresolved."""
        return self._ballot_outcomes.get(transform.ballot_key(sheet))

    # -- stage 8a: late outcomes on already-stored ballots ------------------

    def patch_vote_outcomes(self, report: RunReport, *, max_pages: int = 200) -> dict[str, int]:
        """Attach DIP outcomes to stored ballots that still have none (ENG-303).

        `load_votes` only writes the ballots it downloads, and an incremental
        sync stops at the first one already stored — so a ballot ingested
        before DIP published its `beschlusstenor` would keep an empty result
        forever. This pages the period's result-less ballots out of Convex
        (`votes/missing-result`) and joins them against the outcomes the
        referral stage collected in *this* run. A key the run did not see is
        simply not patched.

        Never writes an empty value and never rewrites a stored one: Convex
        reports a differing stored tenor as a conflict and leaves it
        (`backfillVoteSheetResult`). A ballot whose stored procedure disagrees
        with the procedure this run's walk resolved for the same key is skipped
        here too — the tally collided with some other decision, and attaching
        that decision's outcome would be a guess.
        """
        stage = report.stage("vote-outcomes")
        totals = {
            "sheets_scanned": 0,
            "patches_sent": 0,
            "patched": 0,
            "unchanged": 0,
            "conflicts": 0,
            "unknown": 0,
        }
        if not self._ballot_outcomes:
            stage.notes.append("No DIP outcomes collected this run — nothing to attach")
            return totals

        cursor: dict[str, int] | None = None
        for _ in range(max_pages):
            response = self.loader.missing_vote_result(self.wahlperiode, cursor)
            sheets = response.get("sheets", [])
            totals["sheets_scanned"] += len(sheets)

            patches = []
            for sheet in sheets:
                key = (
                    int(sheet["sitzungnr"]),
                    int(sheet["yesCount"]),
                    int(sheet["noCount"]),
                    int(sheet["abstainCount"]),
                )
                outcome = self._ballot_outcomes.get(key)
                if outcome is None:
                    continue
                stored = sheet.get("dipVorgangId")
                if stored is not None and stored != self._ballot_vorgaenge.get(key):
                    logger.warning(
                        "Ballot %s/%s is linked to procedure %s but its tally resolves "
                        "to %s — not attaching an outcome",
                        sheet["sitzungnr"],
                        sheet["abstimmnr"],
                        stored,
                        self._ballot_vorgaenge.get(key),
                    )
                    continue
                patches.append(
                    {
                        "sitzungnr": sheet["sitzungnr"],
                        "abstimmnr": sheet["abstimmnr"],
                        "result": outcome.result,
                        "resultNote": outcome.note,
                    }
                )

            if patches:
                totals["patches_sent"] += len(patches)
                result = self.loader.patch_vote_result(self.wahlperiode, patches)
                for name in ("patched", "unchanged", "conflicts", "unknown"):
                    totals[name] += result[name]

            if response.get("done"):
                break
            cursor = response.get("nextCursor")
            if cursor is None:
                break
        else:
            logger.warning(
                "Reached the %d-page ceiling attaching outcomes for WP%d",
                max_pages,
                self.wahlperiode,
            )

        stage.notes.append(
            f"{totals['sheets_scanned']} result-less ballots scanned, "
            f"{totals['patched']} given their DIP outcome, {totals['conflicts']} conflicts"
        )
        return totals

    # -- stage 8b: the vote-record scope migration -------------------------

    def backfill_vote_scope(self, report: RunReport) -> None:
        """Copy each vote record's ballot period and date onto the record.

        The migration for the period-scoped vote index — see
        `ConvexLoader.backfill_vote_record_scope`. Runs here, immediately after
        the ballots and immediately *before* the dissent roll-up, because that
        roll-up and the score recomputation both read votes through the new
        index: a record this has not reached is absent from those reads, which
        undercounts rather than mis-attributes, but undercounts silently.

        ⚠ Deployment-wide rather than period-scoped, so on a steady-state sync it
        finds nothing and costs one request. It stays in the run anyway: the rows
        it repairs are the ones nobody knows are there, and the alternative is a
        one-off command somebody has to remember after every historical backfill.
        """
        stage = report.stage("vote-scope")
        migrated = self.loader.backfill_vote_record_scope()
        stage.notes.append(
            f"{migrated} vote record(s) given their ballot's period and date"
            if migrated
            else "every vote record already carries its ballot's period"
        )

    # -- stage 8c: the dissent tally ---------------------------------------

    def backfill_dissent(self, report: RunReport) -> None:
        """Fill in the dissent flags for ballots that predate them.

        Whether a vote broke with the voter's own group depends on how the rest
        of their group voted in the same division, so Convex decides it when the
        ballot lands and stores it (webapp/convex/votes.ts). Ballots ingested
        before that existed carry no flag, and an unflagged ballot is *missing*
        from the tally rather than counted as a loyal vote — so a period-wide
        figure is wrong until this has run once.

        Runs after `load_votes` because that is what produces the ballots it
        reads, and every ballot this run just posted has already been flagged by
        the ingest itself. So on a steady-state sync this walks the period and
        changes nothing, which is cheap and is the point: it is also the repair
        for a tally that has drifted, and there is no way to know it has without
        recomputing it.

        ⚠ The work is **scheduled, not completed**, by the time this returns. The
        route hands each ballot's refresh and each roster slice's roll-up to
        Convex's scheduler so that neither shares a transaction with the walk —
        which is what stopped the old form accumulating three ballots' reads into
        one transaction, and what stopped every ballot writing all ~630 tally
        rows. So the count below is what was *dispatched*; verify the outcome by
        running `scripts/verify-coverage.py` (or `POST /api/pipeline/coverage/vote-scope`
        directly, with the bearer key) and the tallies, rather than by trusting
        this note.
        """
        stage = report.stage("dissent")
        rolled_up = self.loader.backfill_dissent(self.wahlperiode)
        stage.notes.append(
            f"dissent roll-up scheduled for {rolled_up} members"
            if rolled_up
            else "no members to roll up — the period has no roster"
        )

    # -- stage 9: seating --------------------------------------------------

    def generate_seating(self, report: RunReport) -> None:
        """Regenerate the synthetic hemicycle from the roster.

        ⚠ **Not real seats.** §9 is definitive: no machine-readable seat
        assignment exists anywhere — not in the DIP spec, the Stammdaten DTD,
        the protocol XML, bundestag.de or Wikidata. Only the *distribution* is
        derivable, so Convex places right-sized blocs on a standard arc and the
        note says what that does not mean.

        Last, because the roster is its only input and it must reflect this
        run's version of it.
        """
        stage = report.stage("seating")
        response = self.loader.generate_seating(self.wahlperiode)
        seated = response.get("seated")
        stage.notes.append(
            f"{seated} synthetic seats generated — a visualisation of Fraktion sizes, "
            "not a record of where anyone sits (§9)"
            if seated is not None
            else "seating regenerated"
        )
        # Seats are the occupied ones, not every mandate row (ENG-305), so a
        # member who left loses their dot on the next run. Reported so the
        # first run after that change — which removes several — is legible.
        removed = response.get("removed")
        if removed:
            stage.notes.append(f"{removed} seats of members no longer sitting removed")

    # -- helpers -----------------------------------------------------------

    def _dossier_write(
        self,
        stage: StageReport,
        write: Callable[[Sequence[dict[str, Any]]], BatchResult],
        payloads: Sequence[dict[str, Any]],
    ) -> BatchResult | None:
        """One documented-outcomes write (ENG-371), isolated from its host stage.

        These rows ride the activity, referral and motion stages to save the
        WAF a second walk — but they are an unscored side table, and those
        stages are core. Deploys are manual and ordered by hand, so a pipeline
        that reaches a deployment without the `dossier-*` routes would 404 here;
        that must cost the read model, not the day's activities and motions.
        The first refusal is noted on the stage and the rest of the run skips
        the writes, rather than logging the same 404 a few hundred times.

        ⚠ **Not swallowed.** The host stage still advances its watermark, so
        the window this write covered is never re-read by a later sync — any
        refusal (a missing route, a 400, retries exhausted on a 5xx) is a gap.
        So the refusal is persisted as `SyncState.dossier_backfill_owed`, and
        `report_dossier_gap` turns it into a failed optional stage on this run
        and every run after, until `backfill-dossier-outcomes` refills the
        period and clears it. The run is `degraded`, never `success`.

        `ConvexAuthError` is not caught: a rejected key fails every write, and
        the host stage should say so.
        """
        if self._dossier_write_error is not None or not payloads:
            return None
        try:
            return write(payloads)
        except ConvexAuthError:
            raise
        except ConvexError as error:
            self._dossier_write_error = str(error)
            self.state.owe_dossier_backfill(self.wahlperiode, self.started_at.isoformat())
            note = f"⚠ documented-outcomes writes skipped for this run: {error}"
            logger.warning(note)
            stage.notes.append(note)
            return None

    def report_dossier_gap(self, report: RunReport) -> None:
        """Fail the optional `documented-outcomes` stage while a gap is owed.

        A note on the host stage is easy to miss and leaves the run `success`;
        a failed optional stage makes it `degraded`, which the CLI prints, the
        wrapper records and `check-sync-health.py` alerts on as a streak. The
        error repeats every run until the backfill settles it, because no
        later sync can: the windows the refused writes covered are behind the
        watermarks now.
        """
        since = self.state.dossier_backfill_owed_since(self.wahlperiode)
        if since is None:
            return
        stage = report.stage("documented-outcomes")
        cause = f" ({self._dossier_write_error})" if self._dossier_write_error else ""
        stage.error = (
            f"documented-outcomes rows missing since {since}{cause} — run "
            f"`pixi run pipeline backfill-dossier-outcomes --wp {self.wahlperiode}`"
        )
        logger.warning(stage.error)

    def _window(self, stream: str, since: str | None) -> str | None:
        """The `f.aktualisiert.start` this stage should ask for.

        Resolved per stage rather than once per run, because the stages fail
        independently: a stage whose last run died must re-read the window it
        never finished, even though the stages beside it have moved on. An
        explicit `since` — a hand re-read after an incident — overrides every
        stream's own mark.

        `full` returns None regardless, which is what makes a re-run of
        `backfill` fetch the period again rather than resume. The distinction
        is not academic: a backfill that dies at the WAF leaves a watermark at
        whatever it *had* read, and `aktualisiert` order is not `datum` order —
        so resuming from that mark fetches the records amended since, not the
        records not yet seen, and the rest of the period is silently never
        fetched by any later run either. Only an explicit `since` overrides it,
        because that is a human asking for a window by name.
        """
        if since is not None:
            return since
        if self.full:
            return None
        return self.state.since(self.wahlperiode, stream)

    def _require_resolver(self) -> MPResolver:
        if self.resolver is None:
            raise RuntimeError(
                "The roster has not been loaded. Every stage joins to it, and the Convex "
                "mutations reject records naming an MP who is not on it (§11.1)."
            )
        return self.resolver

    def _protocol_unchanged(self, meta: Plenarprotokoll) -> bool:
        """Whether this sitting's XML is byte-identical to the last fetch.

        `xml_hash` is undocumented but present on every Bundestag protocol
        (§5.1), and it is the MD5 of the XML — so this is what lets a daily
        sync skip ~1.2 MB per unchanged sitting.
        """
        if not meta.xml_hash:
            return False
        return self.state.protocol_hash(meta.id) == meta.xml_hash

    def _record_protocol_hash(self, meta: Plenarprotokoll) -> None:
        if meta.xml_hash:
            self.state.record_protocol_hash(meta.id, meta.xml_hash)


# --- entry points ---------------------------------------------------------


def init(
    wahlperiode: int = CURRENT_WAHLPERIODE,
    *,
    settings: Settings | None = None,
    dry_run: bool = False,
    pipeline: Pipeline | None = None,
) -> RunReport:
    """Full backfill of the current electoral period.

    Everything, with no `aktualisiert` filter — which for WP21 is 80 537
    activities over ~806 pages plus 90 protocols and every named ballot. At
    §2.6's pacing that is hours, sequentially, by design.
    """
    return run_backfill(
        wahlperiode, settings=settings, dry_run=dry_run, pipeline=pipeline, mode="init"
    )


def backfill(
    wahlperiode: int,
    *,
    settings: Settings | None = None,
    dry_run: bool = False,
    pipeline: Pipeline | None = None,
) -> RunReport:
    """Backfill one named electoral period.

    The same operation as `init` — see the module docstring. Older periods
    return less for structural reasons the stages report rather than hide: no
    committee data before the current one (§6.4), no protocol XML before WP18
    (§5.2), no vote sheets before roughly WP17 (§4.1).
    """
    return run_backfill(
        wahlperiode, settings=settings, dry_run=dry_run, pipeline=pipeline, mode="backfill"
    )


def sync(
    wahlperiode: int = CURRENT_WAHLPERIODE,
    *,
    since: str | None = None,
    settings: Settings | None = None,
    dry_run: bool = False,
    pipeline: Pipeline | None = None,
) -> RunReport:
    """Daily incremental sync — what the system cron runs.

    Filters on `f.aktualisiert.start`, not on `datum`: documents are amended
    retroactively, and a date-based sync silently misses every edit (§2.5).
    The window comes from the watermark of the last run, overlapped by an hour
    for clock skew (§11.2).

    `since` overrides it, for re-reading a window by hand after an incident.
    A fresh host with no watermark does a full fetch rather than starting from
    now — the alternative is a deployment that is permanently missing whatever
    happened before it was first run.
    """
    owned = pipeline is None
    run = pipeline or Pipeline(wahlperiode, settings=settings, dry_run=dry_run)
    report = RunReport(wahlperiode, "sync")
    try:
        # Each stage resolves its own window from its own stream's mark — see
        # `Pipeline._window`. `since` is the manual override, and passing None
        # is what lets the streams diverge, which is the point of having them.
        marks = run.state.stream_watermarks(wahlperiode)
        if since is not None:
            logger.info("Syncing WP%d for changes since %s (manual window)", wahlperiode, since)
        elif marks:
            logger.info("Syncing WP%d from %s", wahlperiode, marks)
        else:
            logger.info("No watermark for WP%d — this sync is a full fetch", wahlperiode)

        _run_stages(run, report, since=since, incremental=True)
    finally:
        _finish(run, report, owned=owned)
    return report


def run_backfill(
    wahlperiode: int,
    *,
    settings: Settings | None = None,
    dry_run: bool = False,
    pipeline: Pipeline | None = None,
    mode: str = "backfill",
) -> RunReport:
    """The body `init` and `backfill` share."""
    owned = pipeline is None
    run = pipeline or Pipeline(wahlperiode, settings=settings, dry_run=dry_run, full=True)
    report = RunReport(wahlperiode, mode)
    try:
        # `full` on the run rather than only on a fresh `Pipeline`: an injected
        # one (the tests, and any caller reusing a client) must mean the same
        # thing by "backfill" as the CLI does.
        run.full = True
        _run_stages(run, report, since=None, incremental=False)
    finally:
        _finish(run, report, owned=owned)
    return report


def resync_activities(
    wahlperiode: int,
    *,
    settings: Settings | None = None,
    dry_run: bool = False,
    pipeline: Pipeline | None = None,
) -> RunReport:
    """Re-read a period's whole activity stream, Bundestag and Bundesrat.

    The migration for ENG-366/368: rows ingested before this change carry no
    `chamber` and no `documentNumber`, and the daily sync only re-reads what
    DIP has amended, so most of them would never gain one. This walks the
    full window (watermarks ignored, as a backfill does) for the two activity
    streams only — roster and DIP crosswalk first, because the activity join
    needs them — and leaves motions, speeches and votes alone.

    Every write is an upsert on `dipAktivitaetId`, so it is safe to re-run and
    safe to interrupt. WP21 is ~900 DIP pages: hours, sequentially, by design
    (§2.6). Follow it with `bundestrack backfill-signers --wp N`.
    """
    owned = pipeline is None
    run = pipeline or Pipeline(wahlperiode, settings=settings, dry_run=dry_run, full=True)
    report = RunReport(wahlperiode, "resync-activities")
    try:
        run.full = True
        _guard(report, "roster", lambda: run.load_roster(report))
        if run.resolver is None or not run.resolver.roster():
            logger.error("No roster for WP%d — nothing to re-sync", wahlperiode)
            return report
        _guard(report, "dip-persons", lambda: run.link_dip_persons(report))
        _guard(report, "activities", lambda: run.load_activities(report, since=None))
        _guard(
            report,
            "bundesrat-activities",
            lambda: run.load_bundesrat_activities(report, since=None),
        )
    finally:
        _finish(run, report, owned=owned)
    return report


def refresh_government_offices(
    wahlperiode: int,
    *,
    settings: Settings | None = None,
    dry_run: bool = False,
    pipeline: Pipeline | None = None,
) -> RunReport:
    """Rebuild one period's `governmentOffices` without a full sync.

    What an operator runs after editing the override file, and what populates
    WP19/WP20 (Präsidium only — see `load_government_offices`). Needs only the
    Stammdaten download; DIP is not touched.
    """
    owned = pipeline is None
    run = pipeline or Pipeline(wahlperiode, settings=settings, dry_run=dry_run)
    report = RunReport(wahlperiode, "offices")
    try:
        _guard(report, "roster", lambda: run.load_roster(report))
        if run.resolver is not None and run.resolver.roster():
            _guard(report, "government-offices", lambda: run.load_government_offices(report))
    finally:
        _finish(run, report, owned=owned)
    return report


def refresh_mandate_absences(
    wahlperiode: int,
    *,
    settings: Settings | None = None,
    dry_run: bool = False,
    pipeline: Pipeline | None = None,
) -> RunReport:
    """Replay `mandate_absences.json` for one period without a full sync.

    What an operator runs after editing the file. Needs only the Stammdaten
    download (to resolve ids); DIP is not touched. Ranks change only at the
    next finalise — run `scores` afterwards.
    """
    owned = pipeline is None
    run = pipeline or Pipeline(wahlperiode, settings=settings, dry_run=dry_run)
    report = RunReport(wahlperiode, "absences")
    try:
        _guard(report, "roster", lambda: run.load_roster(report))
        if run.resolver is not None and run.resolver.roster():
            _guard(report, "mandate-absences", lambda: run.load_mandate_absences(report))
    finally:
        _finish(run, report, owned=owned)
    return report


def backfill_signer_counts(
    wahlperiode: int,
    *,
    settings: Settings | None = None,
    dry_run: bool = False,
    loader: ConvexLoader | None = None,
    page_size: int = 500,
    max_pages: int = 2_000,
) -> int:
    """Recount `activities.signerCount` over a stored period (ENG-368).

    Pages `POST activities/backfill-signers` by the cursor it returns; each
    page schedules the recount of the documents on it in Convex's own
    transactions, so this returns documents *scheduled*, not rows patched.
    Idempotent. Run after `resync_activities`, which is what gives rows
    ingested before ENG-368 their `documentNumber`.
    """
    resolved = settings or get_settings()
    owned = loader is None
    client = loader or ConvexLoader(
        resolved.require_convex_http_url(), resolved.pipeline_api_key, dry_run=dry_run
    )
    try:
        documents = 0
        cursor: str | None = None
        for _ in range(max_pages):
            response = client.post(
                "activities/backfill-signers",
                {"wahlperiode": wahlperiode, "cursor": cursor, "numItems": page_size},
            )
            documents += int(response.get("documents", 0))
            if client.dry_run or response.get("isDone"):
                return documents
            next_cursor = response.get("continueCursor")
            if not next_cursor or next_cursor == cursor:
                return documents
            cursor = str(next_cursor)
        logger.warning(
            "Signer-count backfill stopped at the %d-page limit — WP%d is incomplete",
            max_pages,
            wahlperiode,
        )
        return documents
    finally:
        if owned:
            client.close()


def months_in(start: date | None, end: date | None) -> list[str]:
    """Every `YYYY-MM` from `start` to `end` inclusive.

    Zero-padded, because `activityScores.monthWindow` rejects anything else —
    and would be right to: `"2021-6"` builds bounds that sort above every real
    date in the year, so the month scores zero and nothing errors.

    An open or unknown bound yields nothing rather than guessing an end. The
    caller is scoring a period it has just ingested; a period whose extent it
    cannot state is one it should not invent months for.
    """
    if start is None or end is None:
        return []
    months: list[str] = []
    year, month = start.year, start.month
    while (year, month) <= (end.year, end.month):
        months.append(f"{year:04d}-{month:02d}")
        year, month = (year + 1, 1) if month == 12 else (year, month + 1)
    return months


def backfill_vote_vorgang(
    wahlperiode: int,
    *,
    settings: Settings | None = None,
    dry_run: bool = False,
    pipeline: Pipeline | None = None,
    max_pages: int = 200,
) -> dict[str, int]:
    """Patch late `dipVorgangId` links and outcomes onto stored ballots (L3, ENG-303).

    The outcome half (`Pipeline.patch_vote_outcomes`) reuses the same referral
    walk and reports under `outcomes_*` keys: a ballot whose `result` is still
    empty gets DIP's `beschlusstenor` if — and only if — its `(sitting, tally)`
    resolved unambiguously.

    A bounded, idempotent alternative to `--full` backfill for the one class of
    miss that `sync` cannot repair on its own: a ballot ingested *before* its
    referring `Vorgangsposition` surfaced in the referrals window lands with
    `dipVorgangId` absent, is added to `state.ingested_ballot_keys`, and an
    incremental sync never revisits it (`load_votes` stops at the first stored
    key). Without this route, the fix is a whole-period ballot re-ingestion,
    which is separately unsafe on a populated table (M2's failure mode) and
    costs the whole listing over the WAF.

    What this does instead:

    1. Walks the referral stream once, populating `_ballot_vorgaenge` with
       every `(sitting, tally) → vorgang_id` DIP publishes for the period.
       Uses the same M1-safe cross-batch merge as the referral stage.
    2. Pages through Convex's `voteSheetsMissingVorgang` for the period.
    3. For each unresolved sheet, joins its `(sitzungnr, yes, no, abstain)`
       against the map and — if resolved — sends a patch.
    4. Batches patches to `votes/backfill-vorgang`, which never writes null
       and skips a row that already carries the same value or a different
       one (see `backfillVoteSheetVorgang`'s `conflicts` counter).

    Returns a dict with `sheets_scanned`, `patches_sent`, `patched`,
    `unchanged`, `conflicts`, `unknown` — so the CLI can print a summary and
    an operator sees a `conflicts > 0` on a run that was supposed to be a
    no-op reassignment.

    ⚠ **Read-only where possible.** A `conflicts` row is left as-is; changing
    a ballot's stored Vorgang is a migration and needs to be an explicit act,
    not a side effect of running this. The route enforces it at the Convex
    end; this function does not paper over it here.

    ⚠ **`full=True` on the Pipeline is load-bearing** and the reason this
    route works at all (NEW-H1 in `/tmp/rereview-source-backed-ingestion-gaps.md`).
    Without it, `load_committee_referrals` would apply the daily sync's
    `STREAM_REFERRALS` watermark to its DIP fetch — and the whole point of
    this route is to catch ballots whose referring `Vorgangsposition` is
    *older* than that watermark, so a windowed fetch is precisely the wrong
    thing.

    ⚠ **The `STREAM_REFERRALS` watermark is preserved** (snapshot before,
    restored after — see `SyncState.restore_watermark`). This is a
    maintenance route that re-reads the whole period; advancing the daily
    sync's own mark would risk shrinking a future sync's window past a real
    record if the two ever raced.
    """
    owned = pipeline is None
    # `full=True` — see the note above. Without it, `load_committee_referrals`
    # windows its fetch on the daily sync's watermark, and the referral
    # records that would have populated `_ballot_vorgaenge` for late-arriving
    # ballots (the exact records this route was written to catch) are the
    # ones that fall outside that window.
    run = pipeline or Pipeline(wahlperiode, settings=settings, dry_run=dry_run, full=True)
    # An injected `pipeline` must also mean "backfill" the same way the CLI
    # does; a caller reusing a Pipeline for tests should not silently get
    # different fetch semantics from the CLI path.
    run.full = True
    report = RunReport(wahlperiode, "backfill-vote-vorgang")
    totals = {
        "sheets_scanned": 0,
        "patches_sent": 0,
        "patched": 0,
        "unchanged": 0,
        "conflicts": 0,
        "unknown": 0,
    }
    # Snapshot the referral mark BEFORE the walk. `load_committee_referrals`
    # calls `state.advance(...)`, and `_finish` persists it — but this route
    # is not the daily sync, and moving that mark forward here would let the
    # next real sync compute `since = max_seen - OVERLAP`, skipping any
    # referral added between the two runs that fell outside the OVERLAP.
    watermark_before = run.state.watermark(wahlperiode, STREAM_REFERRALS)
    try:
        # The roster must exist before anything else runs — this stage does not
        # need it directly, but the referral walk shares `_ballot_vorgaenge`
        # with `_ingest_ballot` and the shared Pipeline instance expects a
        # populated resolver on nearly every path.
        _guard(report, "roster", lambda: run.load_roster(report))
        if run.resolver is None or not run.resolver.roster():
            logger.error("No roster for WP%d — cannot backfill Vorgang links", wahlperiode)
            return totals

        _guard(
            report,
            "committee-referrals",
            lambda: run.load_committee_referrals(report, since=None),
        )
        if not run._ballot_vorgaenge:
            logger.warning(
                "Referral walk found no ballot → Vorgang keys for WP%d — nothing to patch",
                wahlperiode,
            )
            return totals

        cursor: dict[str, int] | None = None
        for _ in range(max_pages):
            response = run.loader.missing_vote_vorgang(wahlperiode, cursor)
            sheets = response.get("sheets", [])
            totals["sheets_scanned"] += len(sheets)

            patches = []
            for sheet in sheets:
                key = (
                    int(sheet["sitzungnr"]),
                    int(sheet["yesCount"]),
                    int(sheet["noCount"]),
                    int(sheet["abstainCount"]),
                )
                vorgang_id = run._ballot_vorgaenge.get(key)
                if vorgang_id:
                    patches.append(
                        {
                            "sitzungnr": sheet["sitzungnr"],
                            "abstimmnr": sheet["abstimmnr"],
                            "dipVorgangId": vorgang_id,
                        }
                    )

            if patches:
                totals["patches_sent"] += len(patches)
                result = run.loader.patch_vote_vorgang(wahlperiode, patches)
                for key in ("patched", "unchanged", "conflicts", "unknown"):
                    totals[key] += result[key]

            if response.get("done"):
                break
            cursor = response.get("nextCursor")
            if cursor is None:
                break
        else:
            logger.warning(
                "Reached the %d-page ceiling on backfill-vote-vorgang for WP%d — "
                "some unresolved sheets remain",
                max_pages,
                wahlperiode,
            )

        # The outcomes ride the same walk (ENG-303), and go second so the
        # procedure links just patched are what the outcome pass checks against.
        outcomes = run.patch_vote_outcomes(report, max_pages=max_pages)
        for key, value in outcomes.items():
            totals[f"outcomes_{key}"] = value
    finally:
        # Restore the referral mark to what the daily sync had before this
        # ran. The referral rows we just re-read have already been upserted
        # (they are idempotent), so the daily sync losing this "advance" is
        # exactly the right outcome — the maintenance route is invisible to
        # the sync's own progress accounting.
        run.state.restore_watermark(wahlperiode, STREAM_REFERRALS, watermark_before)
        _finish(run, report, owned=owned)
    return totals


#: The DIP `f.vorgangstyp` values the documented-outcomes backfill asks for —
#: the covered types, as a repeated filter (DIP ORs them).
DOSSIER_VORGANGSTYPEN = tuple(transform.DOSSIER_AREAS)


def backfill_dossier_outcomes(
    wahlperiode: int,
    *,
    settings: Settings | None = None,
    dry_run: bool = False,
    pipeline: Pipeline | None = None,
) -> RunReport:
    """Fill the documented-outcomes read model for one period (ENG-371).

    The daily sync fills it going forward — roles ride the activity stage,
    events the referral walk, dossiers and promulgations the Vorgang walk — so
    this is the one-off for what was ingested *before* those stages wrote it.
    Three sequential walks, each filtered to the covered dossier types so it
    reads a fraction of the period rather than all of it:

    1. `/aktivitaet` (Drucksache only) → named roles. WP21: 63 069 records,
       ~631 pages (measured 2026-12-08).
    2. `/vorgang` → dossier status and promulgations. WP21: 4 466, ~45 pages.
    3. `/vorgangsposition` → dated events. WP21: 10 468, ~105 pages.

    ~781 requests for WP21, all through the shared pacer (§2.6). Nothing else is
    written: no roster re-post, no activities, motions or feed events, and no
    watermark moves — this is not the daily sync and must not shorten its
    window. The roster is *read* (Stammdaten + DIP `/person`, ~58 requests) to
    resolve DIP person ids; every Convex write is an idempotent upsert, so a run
    that dies is re-run.
    """
    owned = pipeline is None
    run = pipeline or Pipeline(wahlperiode, settings=settings, dry_run=dry_run, full=True)
    report = RunReport(wahlperiode, "backfill-dossier-outcomes")
    marks_before = dict(run.state.watermarks)
    filters = {"f.vorgangstyp": list(DOSSIER_VORGANGSTYPEN)}
    try:
        # Only the resolver sits outside a `_guard`: the roles walk needs it,
        # the other two stages do not, so a failed roster read or roles walk
        # costs the roles and nothing else.
        resolver: MPResolver | None = None
        try:
            dump = run.stammdaten.fetch()
            resolver = MPResolver(dump, wahlperiode, quarantine=run.state.quarantine)
            resolver.link_dip_persons(run.dip.iter_personen(wahlperiode))
            run.resolver = resolver
        except Exception as error:
            logger.exception("Resolver for dossier-roles failed")
            report.stage("dossier-roles").error = f"resolver: {error}"
        if resolver is not None:
            linked = resolver
            _guard(
                report,
                "dossier-roles",
                lambda: _backfill_dossier_roles(run, report, linked, filters),
            )
        _guard(report, "dossiers", lambda: _backfill_dossiers(run, report, filters))
        _guard(report, "dossier-events", lambda: _backfill_dossier_events(run, report, filters))
        if report.ok:
            # Every table refilled for the whole period, so whatever gap a
            # refused daily write left is closed. Not on a partial run: the
            # daily sync keeps reporting the gap until a full one lands.
            run.state.settle_dossier_backfill(wahlperiode)
    finally:
        # Untouched by design, but restored all the same: a stage here that
        # learns to advance a mark would otherwise quietly shorten the daily
        # sync's window.
        run.state.watermarks = marks_before
        _finish(run, report, owned=owned)
    return report


def _backfill_dossier_roles(
    run: Pipeline, report: RunReport, resolver: MPResolver, filters: dict[str, Any]
) -> None:
    stage = report.stage("dossier-roles")
    roles = BatchResult("dossier roles")
    for batch in _batched(
        run.dip.iter_aktivitaeten(run.wahlperiode, **{"f.dokumentart": "Drucksache"}, **filters),
        STREAM_BATCH,
    ):
        payloads = list(transform.dossier_role_payloads(batch, resolver))
        if payloads:
            roles.merge(run.loader.upsert_dossier_roles(payloads))
    stage.result = roles


def _backfill_dossiers(run: Pipeline, report: RunReport, filters: dict[str, Any]) -> None:
    stage = report.stage("dossiers")
    dossiers: list[dict[str, Any]] = []
    promulgations: list[dict[str, Any]] = []
    for vorgang in run.dip.iter_vorgaenge(run.wahlperiode, **filters):
        dossier = transform.dossier_payload(vorgang)
        if dossier is None:
            continue
        dossiers.append(dossier)
        promulgations.extend(transform.promulgation_event_payloads(vorgang))
    stage.result = run.loader.upsert_dossiers(dossiers)
    stage.notes.append(str(run.loader.upsert_dossier_events(promulgations)))


def _backfill_dossier_events(run: Pipeline, report: RunReport, filters: dict[str, Any]) -> None:
    stage = report.stage("dossier-events")
    result = BatchResult("dossier events")
    for batch in _batched(
        run.dip.iter_vorgangspositionen(run.wahlperiode, **filters), STREAM_BATCH
    ):
        payloads = list(transform.dossier_event_payloads(batch, wahlperiode=run.wahlperiode))
        if payloads:
            result.merge(run.loader.upsert_dossier_events(payloads))
    stage.result = result


def repair_vote_sources(
    wahlperiode: int,
    *,
    settings: Settings | None = None,
    dry_run: bool = False,
    pipeline: Pipeline | None = None,
) -> RunReport:
    """Re-ingest every ballot in a period whose stored XLSX URL is stale (ENG-304).

    The repair for ballots replaced before the daily sync could notice them, or
    further back than its unchanged-streak bound reaches. It walks the period's
    whole listing and compares each link against the stored URLs, exactly as
    `load_votes` does on a sync, but never stops early. A link whose URL is
    already stored costs no download, so the cost is the listing pages plus one
    sheet per ballot that actually changed (or is new).

    Idempotent: re-ingestion is an upsert of the sheet, its records and its feed
    events on their natural keys, and once a ballot's URL is current a rerun
    downloads nothing for it.

    ⚠ Needs the `votes/sources` route deployed. A dry run cannot read the stored
    URLs and only reports what the listing would be compared against.
    """
    owned = pipeline is None
    run = pipeline or Pipeline(wahlperiode, settings=settings, dry_run=dry_run)
    report = RunReport(wahlperiode, "repair-vote-sources")
    try:
        _guard(report, "roster", lambda: run.load_roster(report))
        if run.resolver is None or not run.resolver.roster():
            logger.error("No roster for WP%d — cannot repair vote sources", wahlperiode)
            return report
        _guard(
            report,
            "votes",
            lambda: run.load_votes(report, incremental=True, stop_after_unchanged=None),
        )
    finally:
        _finish(run, report, owned=owned)
    return report


def reingest_protocols(
    wahlperiode: int,
    *,
    settings: Settings | None = None,
    dry_run: bool = False,
    pipeline: Pipeline | None = None,
) -> RunReport:
    """Re-parse and re-write every protocol of a period, ignoring `xml_hash`.

    The route for a *parser* change. `backfill` does not do this: its window is
    the whole period, but the hash gate still skips every sitting whose XML is
    byte-identical to the last ingest — which, after ENG-362/364, is all of
    them, although each now parses into more rows (Fragestunde turns) and new
    columns (`zuProtokoll`, `segmentKind`).

    Each sitting is upserted and then pruned to exactly its new parse, so the
    renumbered `speechIndex` leaves no stale row behind. Idempotent: a rerun
    writes the same rows. Records any provisional XML it meets (ENG-365); one
    whose promised date is more than `PROVISIONAL_GRACE` ago is marked
    abandoned in the same run and named in the report.

    Roster first, as on every route — speeches resolve speakers against it.
    Costs one metadata walk plus one ~1.2 MB download per sitting, paced and
    sequential (WP19: 239 sittings).
    """
    owned = pipeline is None
    run = pipeline or Pipeline(wahlperiode, settings=settings, dry_run=dry_run, full=True)
    run.full = True
    report = RunReport(wahlperiode, "reingest-protocols")
    try:
        _guard(report, "roster", lambda: run.load_roster(report))
        if run.resolver is None or not run.resolver.roster():
            logger.error("No roster for WP%d — cannot re-ingest protocols", wahlperiode)
            return report
        _guard(report, "speeches", lambda: run.load_speeches(report, since=None, force=True))
    finally:
        _finish(run, report, owned=owned)
    return report


def recompute_scores(
    wahlperiode: int = CURRENT_WAHLPERIODE,
    *,
    month: str | None = None,
    months: Sequence[str] | None = None,
    settings: Settings | None = None,
    dry_run: bool = False,
    loader: ConvexLoader | None = None,
) -> int:
    """Rescore a period now, rather than waiting for the nightly cron.

    The scoring itself is Convex's — it reads stored rows, so there is nothing
    for Python to compute (webapp/convex/activityScores.ts). This walks the
    slices the HTTP route pages by, which exist because scoring the whole
    chamber in one transaction would exceed Convex's read limit.

    Worth calling after a backfill: the cron recomputes the *current* month
    plus the period total, so a backfill's older months would otherwise stay at
    zero until something touched them.

    Two phases (ENG-368): `scores/recompute` stores each member's raw inputs
    slice by slice, then `scores/finalise` turns one window's inputs into
    percentiles and totals in one transaction. Every finalise runs after all
    of phase 1, period first.

    `months` rescores a list of them in one pass — what a backfill of a closed
    period needs, since every one of its months is historical and the nightly
    sweep will never revisit any of them. The profile trend graphs read exactly
    those rows and mark a missing one as *not computed* rather than as a zero
    (webapp/convex/activityScores.ts `getMonthlyScoresByMP`), so leaving them
    unwritten is visible in the UI rather than merely absent.
    """
    resolved = settings or get_settings()
    owned = loader is None
    client = loader or ConvexLoader(
        resolved.require_convex_http_url(), resolved.pipeline_api_key, dry_run=dry_run
    )
    try:
        # `[None]` is the period total, and it is always recomputed: a month's
        # data changing changes the total, and `recomputeScores` writes the
        # total on every call anyway.
        targets: list[str | None] = list(months) if months else [month]
        scored = 0
        for target in targets:
            scored += client.recompute_scores(wahlperiode, month=target)
        # Phase 2 (ENG-368): percentiles need every member's inputs, so the
        # windows are finalised only once phase 1 has covered all of them —
        # the period first, because each month reuses its frozen r_f and b.
        for target in [None, *(t for t in targets if t is not None)]:
            client.finalise_scores(wahlperiode, month=target)
        logger.info(
            "Recomputed %d scores for WP%d across %d month(s)", scored, wahlperiode, len(targets)
        )
        return scored
    finally:
        if owned:
            client.close()


def _run_stages(run: Pipeline, report: RunReport, *, since: str | None, incremental: bool) -> None:
    """Run every stage in dependency order, isolating failures after the roster.

    The roster is not isolated: without it nothing else can be written, since
    every Convex mutation rejects a record naming an MP who is not on it. The
    later stages are independent of each other, so one source being down should
    not cost the rest of the run.
    """
    # Guarded like a stage: a state file this cannot read must cost the repair,
    # not the run. Unguarded, one bad value would fail every sync before the
    # roster, every day, until someone edited the file by hand.
    _guard(report, "watermark-repair", lambda: _repair_watermarks(run, report))
    _guard(report, "roster", lambda: run.load_roster(report))
    if run.resolver is None or not run.resolver.roster():
        # Guarded like the rest, but *not* continued past: nothing else can be
        # written without a roster, since every Convex mutation rejects a
        # record naming an MP who is not on one. Attempting the later stages
        # would be several hundred 400s naming an MP that does not exist, which
        # buries the actual problem rather than reporting it.
        logger.error("No roster for WP%d — skipping every dependent stage", run.wahlperiode)
        return

    _guard(report, "dip-persons", lambda: run.link_dip_persons(report))
    # `full` on a backfill: a sync wants the contact pages that have aged past
    # `CONTACT_TTL`, a backfill wants all 639 regardless of when they were last
    # read. Both re-post the roster, so neither can blank what the other wrote.
    _guard(report, "enrichment", lambda: run.load_enrichment(report, full=not incremental))
    _guard(report, "committees", lambda: run.load_committees(report))
    _guard(report, "government-offices", lambda: run.load_government_offices(report))
    _guard(report, "mandate-absences", lambda: run.load_mandate_absences(report))
    # Beside the committee seats rather than after the motions, because it is
    # the other half of the committee picture — and deliberately *not* folded
    # into that stage: a referral names no member, so it is a different claim.
    _guard(report, "committee-referrals", lambda: run.load_committee_referrals(report, since=since))
    _guard(report, "activities", lambda: run.load_activities(report, since=since))
    _guard(
        report, "bundesrat-activities", lambda: run.load_bundesrat_activities(report, since=since)
    )
    _guard(report, "motions", lambda: run.load_motions(report, since=since))
    # After the three stages its writes ride on, so a refusal in any of them
    # is reported by this run rather than the next.
    _guard(report, "documented-outcomes", lambda: run.report_dossier_gap(report))
    _guard(report, "speeches", lambda: run.load_speeches(report, since=since))
    _guard(report, "votes", lambda: run.load_votes(report, incremental=incremental))
    # After the votes: the ballots it just wrote were given their outcome on
    # the way in, so what is left is the stored ones DIP has caught up on since.
    _guard(report, "vote-outcomes", lambda: run.patch_vote_outcomes(report))
    # After the votes, because it reads the ballots that stage writes, and
    # before the dissent roll-up, which reads votes through the index this fills.
    _guard(report, "vote-scope", lambda: run.backfill_vote_scope(report))
    # After the votes, because it reads the ballots that stage writes. Guarded
    # like the rest: a failed tally leaves the dissent figure stale, which the
    # UI can state, where an aborted run would leave every later stage undone.
    _guard(report, "dissent", lambda: run.backfill_dissent(report))
    _guard(report, "seating", lambda: run.generate_seating(report))


def _repair_watermarks(run: Pipeline, report: RunReport) -> None:
    """Rewind any stored watermark that lies after this run's start.

    Before every stage, and saved at once rather than at `_finish`: the repaired
    mark is the recovery point, and a run killed mid-stage must not leave the
    poisoned one on disk for the next run to re-derive from a `last_run` that
    has meanwhile moved on. See `SyncState.repair_future_watermarks`.
    """
    repairs = run.state.repair_future_watermarks(run.started_at)
    if not repairs:
        return
    stage = report.stage("watermark-repair")
    for key, poisoned, replacement in repairs:
        stage.notes.append(
            f"{key}: {poisoned} is in the future — rewound to {replacement or '(none: full fetch)'}"
        )
    if not run.dry_run:
        save_state(run.settings.state_path, run.state)


def _guard(report: RunReport, name: str, stage: Any) -> None:
    """Run a stage, recording a failure instead of ending the run.

    The stage appends its own `StageReport` when it starts, so a failure is
    attached to that one where it exists — a stage that failed halfway has
    partial results worth reporting alongside the error.
    """
    before = len(report.stages)
    try:
        stage()
    # Broad on purpose: one source being down must not cost the rest of the run,
    # and the stages after the roster are independent of each other.
    except Exception as error:
        logger.exception("Stage %s failed", name)
        own = report.stages[before] if len(report.stages) > before else report.stage(name)
        own.error = str(error)


def _finish(run: Pipeline, report: RunReport, *, owned: bool) -> None:
    """Persist state and close clients, whatever happened.

    State is written even on a failed run: the stages that *did* finish moved
    the watermark to timestamps they actually saw, and discarding that would
    make the next sync re-read everything they already wrote.
    """
    report.quarantined = len(run.state.quarantine)
    run.state.finish()
    if not run.dry_run:
        save_state(run.settings.state_path, run.state)
    if owned:
        run.close()


def _batched[T](items: Iterable[T], size: int) -> Iterator[list[T]]:
    """Group a stream into lists, without materialising the whole stream.

    `itertools.batched` exists in 3.12 and returns tuples; this returns lists
    because every consumer here builds one anyway, and the generator form is
    what keeps an 80 537-record fetch streaming.
    """
    batch: list[T] = []
    for item in items:
        batch.append(item)
        if len(batch) >= size:
            yield batch
            batch = []
    if batch:
        yield batch


def _outside_period(ballot_date: date | None, window: tuple[date | None, date | None]) -> bool:
    """Whether a listed ballot's date puts it outside a Wahlperiode.

    Answers False whenever it cannot be sure, and every branch here is that
    rule applied: an undated row (the pre-2012 tail prints no date, §4.1), a
    period the dump gives no bounds for, and an open upper bound all fall
    through to a download and let the sheet's own `Wahlperiode` column decide.
    A false negative costs one ~200 KB download; a false positive silently
    drops a ballot from the record, and the sheets are the only source that
    carries absences (§4.2).
    """
    if ballot_date is None:
        return False
    start, end = window
    if start and ballot_date < start:
        return True
    return bool(end and ballot_date > end)


def _before_period(ballot_date: date | None, window: tuple[date | None, date | None]) -> bool:
    """Whether a listed ballot is dated before the period began — False when unsure."""
    start, _ = window
    return bool(ballot_date and start and ballot_date < start)


def _ballot_key(sheet: VoteSheet) -> str:
    return f"{sheet.wahlperiode}/{sheet.sitzungnr}/{sheet.abstimmnr}"


@dataclass
class _StoredVoteSources:
    """A period's stored ballots, indexed both ways by the XLSX they came from."""

    #: XLSX URL → `wp/sitzung/abstimmung`.
    by_url: dict[str, str]
    #: `wp/sitzung/abstimmung` → the stored URL, None for a sheet without one.
    by_key: dict[str, str | None]

    @classmethod
    def from_rows(cls, wahlperiode: int, rows: Iterable[dict[str, Any]]) -> _StoredVoteSources:
        by_url: dict[str, str] = {}
        by_key: dict[str, str | None] = {}
        for row in rows:
            key = f"{wahlperiode}/{int(row['sitzungnr'])}/{int(row['abstimmnr'])}"
            url = row.get("sourceUrl")
            by_key[key] = url
            if url:
                by_url[url] = key
        return cls(by_url=by_url, by_key=by_key)


def _as_batch(response: dict[str, Any]) -> dict[str, Any]:
    """A single-row mutation's `{created}` as a batch result's counters."""
    created = bool(response.get("created"))
    return {"inserted": int(created), "updated": int(not created)}


__all__ = [
    "CURRENT_WAHLPERIODE",
    "Pipeline",
    "RunReport",
    "StageReport",
    "backfill",
    "backfill_dossier_outcomes",
    "init",
    "recompute_scores",
    "reingest_protocols",
    "repair_vote_sources",
    "sync",
]
