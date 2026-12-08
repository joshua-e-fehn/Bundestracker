"""What one sync needs to remember for the next one.

A JSON file beside the pipeline, holding three things:

- **The watermarks** — the high-water `aktualisiert` an incremental sync filters
  on. §11.2 is specific about what it must be: *the max `aktualisiert` actually
  seen*, not wall-clock time. A clock-based watermark drops any record whose
  timestamp fell between the last query and the run finishing, and it never
  comes back, because the next window starts after it.

  One per **stream**, not one per period. The stages fail independently — that
  is the point of isolating them — so a single shared watermark would let a
  stage that succeeded advance past the window a stage that *failed* still
  needs. A run where activities land and protocols are blocked by the WAF
  would move the mark to today, and tomorrow's sync would never ask for those
  protocols again: the sitting is lost, silently and permanently. Keyed
  `<wahlperiode>:<stream>`, each stream advances only on its own evidence.

- **The quarantine** (§7.3) — names the roster could not resolve, retried on
  later syncs rather than dropped. See `pipeline.join`.

- **The Stammdaten `<VERSION>`** — a Unix timestamp, and the cheapest change
  detector there is (§6.2). Worth persisting so a refresh is visible; the dump
  is re-downloaded every sync regardless, since there is no metadata endpoint
  to ask first.

- **When each mandate's contact block was last fetched** — the biography pages
  are ~280 KB each and there are 639 of them, so re-reading the lot every sync
  is ~175 MB through a WAF that counts bytes (§2.6). There is no hash and no
  `Last-Modified` to gate on the way protocols have `xml_hash`, so the gate is
  age: `contact_is_stale`. See `CONTACT_TTL`.

  Keyed `<wahlperiode>:<internal id>`, and for the same reason the watermarks
  are keyed per stream: a shared key lets one run's success suppress a fetch a
  *different* run still needs. Contact blocks land on the mandate row, which is
  per period — so a bare-id stamp written by a historical backfill marked the
  current period fresh, and the chamber a reader is actually looking at went
  unenriched. See `contact_key`.

- **Which ingested protocols were provisional** — a *vorläufige* XML lacks its
  annexes (ENG-365). The sync re-asks DIP about each one for a short grace
  period after the date its closing line promised, then stops: as measured,
  the complete version is published as PDF only. See `provisional_protocols`.

A file rather than a Convex table on purpose: it is operational state about
*fetching*, not data about parliament, and the sync must be able to decide what
to fetch before it can reach a deployment. Losing it costs a wider window, not
correctness — every write downstream is an upsert on a natural key.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Iterable
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

from pydantic import BaseModel, Field

from bundestrack.pipeline.join import Quarantine

logger = logging.getLogger(__name__)

#: How far back to re-read beyond the recorded watermark.
#:
#: §11.2 asks for the window to overlap "slightly to tolerate clock skew". An
#: hour, because DIP timestamps carry a `+02:00` offset and the risk being
#: hedged is a machine whose clock disagrees with the API's — and because
#: re-reading an hour costs a handful of pages against a WAF that punishes
#: volume (§2.6), while missing an hour costs records that never return.
OVERLAP = timedelta(hours=1)

#: The independently-watermarked fetch streams. One per stage that filters on
#: `f.aktualisiert.start`, so a stage that failed keeps its window — see the
#: module docstring.
STREAM_ACTIVITIES = "activities"
STREAM_MOTIONS = "motions"
STREAM_PROTOCOLS = "protocols"
#: Committee referrals walk `/vorgangsposition`, which no other stage filters on
#: `f.aktualisiert.start` — so it gets its own mark rather than sharing the
#: motions one, for the reason in the module docstring: a shared watermark lets
#: a stage that succeeded advance past the window a failed stage still needs.
STREAM_REFERRALS = "committee-referrals"

#: How far back the protocol stream re-reads, in place of `OVERLAP`.
#:
#: DIP *backdates* protocol amendments. 21/108 and 21/110 carry
#: `aktualisiert = 2026-12-02T10:26:47+01:00` / `…T14:06:21+01:00`, yet the
#: 2026-12-03 and 2026-12-04 02:17 UTC syncs both asked for
#: `f.aktualisiert.start=2026-12-01T10:44:06+01:00` and got only 21/113 back —
#: the amendments surfaced in the index at least ~36 hours after the timestamp
#: they carry. An hour of overlap cannot see a record that appears a day and a
#: half in the past: the moment any later-stamped protocol lands first (a new
#: sitting, every sitting week), the mark moves past the amendment and no later
#: run asks for it again.
#:
#: Two weeks, because the cost is almost nothing and the miss is permanent.
#: `/plenarprotokoll` serves 100 records a page and WP21 sees a handful of
#: protocol updates a week, so the wider window is still one metadata request;
#: the ~1.2 MB XML behind each record stays gated by `xml_hash`, so an
#: unchanged sitting re-listed by the wider window costs no download.
PROTOCOL_LOOKBACK = timedelta(days=14)

#: Streams whose re-read window differs from `OVERLAP`. Only protocols, today:
#: the late-indexing above was measured there, and the other streams page
#: hundreds of records a day where a two-week re-read is not free.
STREAM_OVERLAP: dict[str, timedelta] = {STREAM_PROTOCOLS: PROTOCOL_LOOKBACK}

#: How much further back than the earliest trusted evidence a poisoned
#: watermark is rewound — see `SyncState.repair_future_watermarks`.
#:
#: A week, because the trusted evidence is only a *bound* on what the poisoned
#: stream had fetched, not a record of it: `last_run` and the sibling streams'
#: marks say when *some* stage last succeeded, not when this one did. Re-reading
#: a week of DIP updates is a few thousand idempotent upserts; guessing the
#: rewind short loses records that no later run asks for again.
POISONED_WATERMARK_REWIND = timedelta(days=7)

#: How far past the run's start a record's `aktualisiert` may be before
#: `advance` logs it as a warning rather than routine. A stage running hours
#: into a sync legitimately reads records amended after the run began; a
#: timestamp days ahead is a source anomaly.
FUTURE_TIMESTAMP_WARNING = timedelta(days=1)

#: How long a fetched contact block stays fresh.
#:
#: Unlike the protocol XML, which publishes an `xml_hash` that makes "has this
#: changed?" a free question (§5.1), the biography pages offer nothing to
#: compare — so freshness here is age rather than identity. Thirty days is
#: chosen against what actually changes on those pages: a constituency office
#: address or a new social account, neither of which is time-critical, against
#: a re-read that costs ~280 KB per MP through a WAF that counts bytes (§2.6).
#: A daily sync therefore refreshes roughly a thirtieth of the roster.
CONTACT_TTL = timedelta(days=30)

#: How long past its promised date a provisional protocol is still re-checked
#: (ENG-365). The research that motivated the re-check assumed the final XML
#: replaces the provisional one. The data says otherwise. On 2026-12-07 all 21
#: provisional WP21 XMLs still matched DIP's current `xml_hash`, 21/14 seventeen
#: months after its promised date. 13 WP19/20 XMLs, the oldest promised for
#: October 2018, were still provisional too. 21/40's final PDF (`pdf_hash`
#: matching DIP) has 18 annexes where its XML has 4. The complete protocol
#: is a PDF. Two weeks is the insurance window in case a replacement ever
#: arrives on time. After it, the entry is marked abandoned, reported once,
#: and no longer costs a DIP request per sync. Without this bound, the waiting
#: list and its daily requests would only grow (21 for WP21 today).
PROVISIONAL_GRACE = timedelta(days=14)


class ProvisionalProtocol(BaseModel):
    """One ingested protocol whose XML was still the provisional version."""

    wahlperiode: int
    #: `21/14` — for the report, so a reader sees which sitting is waiting.
    dokumentnummer: str
    #: The date the protocol's closing line promised the final version for, ISO
    #: 8601, or None when the line could not be read.
    final_expected: str | None = None
    #: The day the provisional XML was ingested, ISO 8601. The grace period is
    #: counted from it when `final_expected` is unreadable.
    recorded_on: str | None = None
    #: Past `PROVISIONAL_GRACE` with no new XML. The final version exists only
    #: as PDF, so its annex speeches are missing from the speeches table. Kept
    #: as a record of which sittings are incomplete, never re-checked.
    abandoned: bool = False

    def expires_on(self) -> date | None:
        """The last day this protocol is re-checked, or None if no date is known."""
        base = self.final_expected or self.recorded_on
        return date.fromisoformat(base) + PROVISIONAL_GRACE if base else None


class SyncState(BaseModel):
    """Everything a run inherits from the one before it."""

    #: Max `aktualisiert` seen, keyed `<wahlperiode>:<stream>`, as an ISO 8601
    #: string with offset — the format `f.aktualisiert.start` expects (§2.5).
    watermarks: dict[str, str] = Field(default_factory=dict)
    #: The Stammdaten dump's `<VERSION>` at the last successful run.
    stammdaten_version: str | None = None
    quarantine: Quarantine = Field(default_factory=Quarantine)
    #: DIP protocol id → the `xml_hash` last ingested. Undocumented but present
    #: on every Bundestag protocol (§5.1), and the MD5 of the XML — so this is
    #: what lets a sync skip re-downloading ~1.2 MB per unchanged sitting.
    protocol_hashes: dict[str, str] = Field(default_factory=dict)
    #: DIP protocol id → the provisional protocol ingested under it (ENG-365).
    #: A *vorläufige* XML lacks annexes. 21/40's has 4 where the final PDF has
    #: 18. Its closing line promises the final version for a date. Its record
    #: is re-read by id each sync until `PROVISIONAL_GRACE` past that date, and
    #: the entry is dropped if an ingest parses a final version. After the
    #: grace period it is kept but marked `abandoned`. Whether a new version
    #: arrived is still decided by `protocol_hashes`.
    provisional_protocols: dict[str, ProvisionalProtocol] = Field(default_factory=dict)
    #: Ballots already ingested, per Wahlperiode, as `wp/sitzung/abstimmung`.
    #: The named-vote listing ignores every date parameter tried in research
    #: (§4.1), so an incremental run cannot ask the server for new ballots — it
    #: pages from the newest and stops at the first one in here.
    ingested_ballot_keys: dict[str, list[str]] = Field(default_factory=dict)
    #: Periods whose ballots must all be re-walked by the next votes stage,
    #: because a name that was quarantined from a vote sheet (or may have been
    #: resolved stale) now resolves, and its rows sit in ballots already stored
    #: — which the incremental walk never revisits (ENG-309). Persisted, not a
    #: run-local flag: the roster stage clears the quarantine entry and the
    #: state is saved whatever the votes stage did, so a votes stage that
    #: failed, a run killed mid-walk, or a command that never runs the votes
    #: stage would otherwise spend the recovery and lose the rows for good.
    #: Cleared only by `settle_vote_rewalk`, after a complete walk.
    vote_rewalk_periods: list[int] = Field(default_factory=list)
    #: `<wahlperiode>:<internal id>` → when that mandate's contact block was
    #: last fetched, ISO 8601. The gate on a ~280 KB-per-MP re-read — see
    #: `CONTACT_TTL`.
    #:
    #: ⚠ **Keyed by period, not by human.** An MP who sat in WP20 and sits in
    #: WP21 is two mandate rows (`mps` is keyed `(internalId, wahlperiode)`),
    #: and each carries its own contact block. A bare-id key made one stamp
    #: speak for both, so a historical backfill that fetched a member's page
    #: for WP20 marked the *current* period fresh and starved stage 3 of the
    #: period a reader is actually looking at. See `contact_key`.
    contact_fetched_at: dict[str, str] = Field(default_factory=dict)
    #: `<wahlperiode>` → when a daily sync first failed to write the documented-
    #: outcomes read model (ENG-371) for that period, ISO 8601. Those rows ride
    #: the activity, referral and motion stages, which advance their watermarks
    #: whether or not the side write landed — so once one is refused, the window
    #: it covered is never re-read by a later sync. Persisted rather than noted,
    #: so the gap keeps every run `degraded` until `backfill-dossier-outcomes`
    #: refills the period and clears it (`settle_dossier_backfill`).
    dossier_backfill_owed: dict[str, str] = Field(default_factory=dict)
    #: When the last run finished. Reported by `status`, never used as a
    #: watermark — see the module docstring for why that distinction matters.
    last_run: str | None = None

    @staticmethod
    def _key(wahlperiode: int, stream: str) -> str:
        return f"{wahlperiode}:{stream}"

    def watermark(self, wahlperiode: int, stream: str) -> str | None:
        return self.watermarks.get(self._key(wahlperiode, stream))

    def since(self, wahlperiode: int, stream: str) -> str | None:
        """The `f.aktualisiert.start` value for one stream's incremental fetch.

        The stored watermark minus the stream's overlap — `OVERLAP`, or its
        entry in `STREAM_OVERLAP` (protocols re-read two weeks, because DIP
        indexes their amendments late; see `PROTOCOL_LOOKBACK`). The overlap
        only widens the *query*: the stored mark itself still advances to the
        newest `aktualisiert` seen. Returns None when nothing has
        been recorded, which is how a `sync` on a fresh host becomes a full
        fetch rather than one that silently starts from now and never
        backfills — and how a stream whose stage failed last night re-reads
        the window it never finished.
        """
        stored = self.watermark(wahlperiode, stream)
        if not stored:
            return None
        parsed = _parse(stored)
        if parsed is None:
            logger.warning(
                "Ignoring unparseable %s watermark %r for WP%d", stream, stored, wahlperiode
            )
            return None
        return (parsed - STREAM_OVERLAP.get(stream, OVERLAP)).isoformat()

    def advance(
        self,
        wahlperiode: int,
        stream: str,
        seen: datetime | Iterable[datetime] | None,
        *,
        ceiling: datetime | None = None,
    ) -> None:
        """Move one stream's watermark forward to a timestamp actually observed.

        Monotonic: a batch whose newest record is older than the stored
        watermark — a re-read of the overlap window, or a backfill of an older
        period — must not move it backwards, or the next sync would re-read
        everything since.

        `seen` is every `aktualisiert` the stage read (or one of them). The mark
        becomes the newest that is **not after `ceiling`** — the run's start, or
        now when the caller has none. DIP serves the occasional record whose
        `aktualisiert` lies in the future (WP21 carried one stamped 2026-11-12
        in July 2026), and storing that as the mark made every later sync ask
        for "changes since November": DIP answered `numFound = 0` and the
        activity stream ingested nothing for three months while exiting 0.

        A future record is simply not evidence. The mark stays a timestamp DIP
        actually published — never the run's own clock, which no source
        observed and which would hide any record DIP indexes late. A batch of
        nothing but future records does not move the mark at all; the next run
        re-reads the same window and re-upserts them, which is idempotent. The
        records keep their source timestamps; only the cutoff ignores them.

        Naive timestamps are read as UTC (`_aware`), so one malformed value
        cannot turn into a comparison error that fails every later run.
        """
        if seen is None:
            return
        observed = [seen] if isinstance(seen, datetime) else list(seen)
        if not observed:
            return
        bound = _aware(ceiling or datetime.now(UTC))
        usable = [stamp for stamp in observed if _aware(stamp) <= bound]
        future = len(observed) - len(usable)
        if future:
            newest_future = max(observed, key=_aware)
            # Seconds past the run start are routine — a stage hours into a run
            # reads records amended since it began. Days past it are the anomaly
            # this guard exists for, and worth a warning in the log.
            level = (
                logging.WARNING
                if _aware(newest_future) - bound > FUTURE_TIMESTAMP_WARNING
                else logging.INFO
            )
            logger.log(
                level,
                "WP%d %s: %d record(s) updated after the run started (%s), newest %s — "
                "not used as the watermark",
                wahlperiode,
                stream,
                future,
                bound.isoformat(),
                newest_future.isoformat(),
            )
        if not usable:
            return
        newest = max(usable, key=_aware)
        current = _parse(self.watermark(wahlperiode, stream))
        if current is not None and current >= _aware(newest):
            return
        # Stored aware: the mark is sent back to DIP as `f.aktualisiert.start`,
        # and how DIP reads an offset-less value is unverified. An aware source
        # value keeps its own offset unchanged.
        self.watermarks[self._key(wahlperiode, stream)] = _aware(newest).isoformat()

    def repair_future_watermarks(self, now: datetime) -> list[tuple[str, str, str | None]]:
        """Rewind every stored watermark that lies after `now`.

        The repair for state written before `advance` was bounded. A mark in
        the future is not evidence of anything fetched — it is one bad source
        timestamp — so it cannot simply be clamped to `now`: that would skip
        every record updated between the stream's last real fetch and today,
        which for the July 2026 poisoning was three months of WP21 activity.

        It is rewound instead to the earliest *trusted* evidence of when the
        state last moved — `last_run` and the same period's marks that are not
        in the future — less `POISONED_WATERMARK_REWIND`, because that evidence
        bounds the poisoned stream's last fetch rather than recording it. With
        no trusted evidence at all the mark is dropped, which makes the stream a
        full fetch: the same trade `load_state` makes for a corrupt file.

        Persisted by the caller *before* any stage runs, rather than recomputed
        from `last_run` on every read: `last_run` advances on every run, failed
        stages included, so a recovery point derived from it afresh would creep
        forward past records a failed stream never fetched.

        Returns `(key, poisoned value, replacement)` for each repair, so the run
        can report it.
        """
        now = _aware(now)
        # Evidence is taken from the state as it was *before* any repair. A mark
        # rewound a moment ago is synthetic — derived from evidence, not
        # evidence itself — and letting it vouch for the next poisoned key
        # makes the result depend on key order (two poisoned streams would
        # rewind the second a further week from the first's guess).
        trusted: dict[str, list[datetime]] = {}
        for key, value in self.watermarks.items():
            parsed = _parse(value)
            if parsed is not None and parsed <= now:
                trusted.setdefault(key.split(":", 1)[0], []).append(parsed)
        last_run = _parse(self.last_run)
        trusted_run = last_run if last_run is not None and last_run <= now else None

        repairs: list[tuple[str, str, str | None]] = []
        for key, value in sorted(self.watermarks.items()):
            stored = _parse(value)
            if stored is None or stored <= now:
                continue
            evidence = list(trusted.get(key.split(":", 1)[0], []))
            if trusted_run is not None:
                evidence.append(trusted_run)
            if evidence:
                replacement = (
                    (min(evidence) - POISONED_WATERMARK_REWIND)
                    .astimezone(stored.tzinfo)
                    .isoformat()
                )
                self.watermarks[key] = replacement
            else:
                replacement = None
                del self.watermarks[key]
            logger.warning(
                "Watermark %s was %s, after the run started (%s) — rewound to %s",
                key,
                value,
                now.isoformat(),
                replacement or "(none: full fetch)",
            )
            repairs.append((key, value, replacement))
        return repairs

    def restore_watermark(self, wahlperiode: int, stream: str, value: str | None) -> None:
        """Set a stream's watermark to a prior value, moving it backwards if needed.

        Unlike `advance`, this is **not monotonic**: it exists precisely so a
        maintenance route that has to re-read a window (`backfill_vote_vorgang`
        is the one caller today) can restore the daily sync's mark after its
        own walk, rather than advancing past what the sync has actually
        processed. A caller must snapshot the mark before its walk and restore
        with the snapshot after — `value=None` removes the key, which is the
        pre-walk state for a fresh watermark.

        ⚠ Never call this from the normal sync path. The monotonic guarantee
        `advance` gives — "the mark never moves back over records we know we
        wrote" — is what makes an interrupted or retried sync safe to resume,
        and this method deliberately bypasses it.
        """
        key = self._key(wahlperiode, stream)
        if value is None:
            self.watermarks.pop(key, None)
        else:
            self.watermarks[key] = value

    def newest_watermark(self, wahlperiode: int) -> str | None:
        """The furthest any stream has reached — for `status` to report.

        The *minimum* would be the honest "everything before this is certainly
        ingested" figure, but it reads as the pipeline being days behind
        whenever one stream legitimately has no recent records. `status` shows
        this and the per-stream detail beneath it.
        """
        marks = [
            value for key, value in self.watermarks.items() if key.startswith(f"{wahlperiode}:")
        ]
        return max(marks) if marks else None

    def stream_watermarks(self, wahlperiode: int) -> dict[str, str]:
        """Every stream's mark for one period, for reporting."""
        prefix = f"{wahlperiode}:"
        return {
            key.removeprefix(prefix): value
            for key, value in sorted(self.watermarks.items())
            if key.startswith(prefix)
        }

    # -- protocol hashes ---------------------------------------------------

    def protocol_hash(self, protocol_id: str) -> str | None:
        return self.protocol_hashes.get(protocol_id)

    def record_protocol_hash(self, protocol_id: str, xml_hash: str) -> None:
        """Remember a sitting's XML hash, once its speeches have landed.

        Recorded *after* a successful ingest rather than at download, so a run
        that dies between fetching and writing re-fetches that sitting next
        time instead of skipping it forever.
        """
        self.protocol_hashes[protocol_id] = xml_hash

    # -- provisional protocols (ENG-365) -----------------------------------

    def provisional_ids(self, wahlperiode: int) -> list[str]:
        """The DIP ids of this period's protocols still awaiting a final XML.

        Abandoned entries are excluded. Their final version is PDF only, so
        asking DIP again costs a request and can return nothing new.
        """
        return sorted(
            protocol_id
            for protocol_id, entry in self.provisional_protocols.items()
            if entry.wahlperiode == wahlperiode and not entry.abandoned
        )

    def abandoned_provisional_ids(self, wahlperiode: int) -> list[str]:
        """This period's provisional protocols that will not be re-checked again."""
        return sorted(
            protocol_id
            for protocol_id, entry in self.provisional_protocols.items()
            if entry.wahlperiode == wahlperiode and entry.abandoned
        )

    def record_provisional(
        self,
        protocol_id: str,
        *,
        wahlperiode: int,
        dokumentnummer: str,
        final_expected: str | None,
        recorded_on: str | None = None,
    ) -> None:
        self.provisional_protocols[protocol_id] = ProvisionalProtocol(
            wahlperiode=wahlperiode,
            dokumentnummer=dokumentnummer,
            final_expected=final_expected,
            recorded_on=recorded_on,
        )

    def abandon_expired_provisional(self, wahlperiode: int, today: date) -> list[str]:
        """Mark waiting protocols past their grace period abandoned.

        Returns the newly abandoned ids, so the caller reports each one once.
        An entry with no readable date never expires here, because there is
        nothing to count from. `record_provisional` always sets `recorded_on`
        from the pipeline, so only a hand-written entry lacks both dates.
        """
        expired: list[str] = []
        for protocol_id in self.provisional_ids(wahlperiode):
            entry = self.provisional_protocols[protocol_id]
            last_day = entry.expires_on()
            if last_day is not None and today > last_day:
                entry.abandoned = True
                expired.append(protocol_id)
        return expired

    def settle_provisional(self, protocol_id: str) -> bool:
        """Forget a protocol whose final version has been ingested. True if it was waiting."""
        return self.provisional_protocols.pop(protocol_id, None) is not None

    # -- contact freshness -------------------------------------------------

    @staticmethod
    def contact_key(internal: str, wahlperiode: int) -> str:
        """What one mandate's contact freshness is remembered under.

        Period-scoped for the same reason `mps` is keyed `(internalId,
        wahlperiode)`: the row a contact block lands on is the *mandate*, not
        the human, and an MP re-elected into the next period has two of them.

        Before this, one bare-id stamp spoke for every period at once, and the
        consequence was not theoretical — a WP19 backfill running against
        production stamped members who also sit in WP21, so the next WP21 sync
        found them "fresh", fetched nothing, and left the current chamber's
        contact blocks unfilled. The period a reader is looking at was starved
        by a fetch for a period nobody was looking at.
        """
        return f"{wahlperiode}:{internal}"

    def contact_is_stale(
        self, internal: str, wahlperiode: int, *, now: datetime | None = None
    ) -> bool:
        """Whether this mandate's biography page is worth re-reading.

        True for a mandate never fetched, which is what makes a first run fetch
        everyone. After that it is age against `CONTACT_TTL` — the pages carry
        no hash or `Last-Modified` to ask a cheaper question with.

        An unparseable stamp is treated as stale rather than fresh: the cost of
        being wrong is one ~280 KB re-read, against a contact block that would
        otherwise never refresh again.

        A stamp written before the key carried a period is likewise read as
        stale rather than adopted into one. It genuinely is ambiguous — the
        same dict held stamps from a WP21 sync and a WP19 backfill alike — and
        of the two ways to be wrong, guessing "current" re-creates exactly the
        starvation this key exists to end, while guessing "stale" costs one
        wider fetch, once. That is the trade this file already makes for a lost
        state file (see the module docstring).
        """
        stamp = self.contact_fetched_at.get(self.contact_key(internal, wahlperiode))
        if not stamp:
            return True
        try:
            fetched = datetime.fromisoformat(stamp)
        except ValueError:
            logger.warning("Ignoring unparseable contact timestamp %r for %s", stamp, internal)
            return True
        return (now or datetime.now(UTC)) - fetched >= CONTACT_TTL

    def record_contact_fetch(
        self, internal: str, wahlperiode: int, *, now: datetime | None = None
    ) -> None:
        """Mark one mandate's contact block as fetched.

        ⚠ Only for a fetch that actually *parsed* a block — see
        `MPContact.is_empty` and the call site in `pipeline.sync._load_contacts`.
        A 200 carrying no contact block at all is a page this pipeline failed to
        read, not a member with nothing published, and stamping the two alike
        made the failures permanent: an unparsed page was marked fresh for 30
        days, so the MPs it affected never retried.
        """
        self.contact_fetched_at[self.contact_key(internal, wahlperiode)] = (
            now or datetime.now(UTC)
        ).isoformat()

    # -- ballots -----------------------------------------------------------

    def ingested_ballots(self, wahlperiode: int) -> list[str]:
        return self.ingested_ballot_keys.get(str(wahlperiode), [])

    def record_ballot(self, wahlperiode: int, key: str) -> None:
        keys = self.ingested_ballot_keys.setdefault(str(wahlperiode), [])
        if key not in keys:
            keys.append(key)

    def owe_vote_rewalk(self, wahlperiode: int) -> None:
        if wahlperiode not in self.vote_rewalk_periods:
            self.vote_rewalk_periods.append(wahlperiode)

    def vote_rewalk_owed(self, wahlperiode: int) -> bool:
        return wahlperiode in self.vote_rewalk_periods

    def settle_vote_rewalk(self, wahlperiode: int) -> None:
        if wahlperiode in self.vote_rewalk_periods:
            self.vote_rewalk_periods.remove(wahlperiode)

    def owe_dossier_backfill(self, wahlperiode: int, since: str) -> None:
        # `setdefault`: the first refusal dates the gap, a later one is inside it.
        self.dossier_backfill_owed.setdefault(str(wahlperiode), since)

    def dossier_backfill_owed_since(self, wahlperiode: int) -> str | None:
        return self.dossier_backfill_owed.get(str(wahlperiode))

    def settle_dossier_backfill(self, wahlperiode: int) -> None:
        self.dossier_backfill_owed.pop(str(wahlperiode), None)

    def finish(self) -> None:
        self.last_run = datetime.now(UTC).isoformat()


def _aware(moment: datetime) -> datetime:
    """`moment`, read as UTC when it carries no offset.

    DIP stamps every record with `+01:00`/`+02:00`, and every mark this module
    writes keeps that offset — but the models accept a naive `datetime`, and
    one naive value compared against an aware one raises `TypeError`. Before
    any stage runs, that would fail every sync until the state file was edited
    by hand, so a naive value is given a reading instead of an error.
    """
    return moment if moment.tzinfo is not None else moment.replace(tzinfo=UTC)


def _parse(value: str | None) -> datetime | None:
    """An aware ISO timestamp from the state file, or None when absent or unreadable."""
    if not value:
        return None
    try:
        return _aware(datetime.fromisoformat(value))
    except ValueError:
        return None


def load_state(path: Path) -> SyncState:
    """Read the state file, or start empty.

    A missing file is the normal first run. A corrupt one is logged and
    ignored rather than fatal: the cost is a wider fetch window, and refusing
    to run until an operator repairs a cache file would take the pipeline down
    for something that repairs itself.
    """
    if not path.exists():
        return SyncState()
    try:
        return SyncState.model_validate_json(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        logger.warning("Could not read %s (%s) — starting from an empty state", path, error)
        return SyncState()


def save_state(path: Path, state: SyncState) -> None:
    """Write the state file atomically.

    Via a temporary file and a rename, because the alternative is a run killed
    mid-write leaving truncated JSON — which `load_state` would then discard,
    turning a crash into a full re-fetch on a WAF-protected API (§2.6).
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(f"{path.suffix}.tmp")
    temporary.write_text(
        json.dumps(state.model_dump(mode="json"), indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    temporary.replace(path)
