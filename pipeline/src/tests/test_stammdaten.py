"""The MP roster, and the name join that everything without an id depends on.

`MdB-Stammdaten-excerpt.zip` holds five real `<MDB>` records chosen for what
each one breaks:

- **Bilger** (`11004011`) — the documented ID join: this is the protocol XML's
  `<redner id>`, and a 404 against DIP `/person`.
- **Laschet** — a committee chair, listed **twice** (§6.3).
- **Heil** — an `ORTSZUSATZ`, which already carries its parentheses (§7.1).
- **von Stetten** — `ADEL` + `PRAEFIX`, which the vote sheets print together as
  `Frhr. von` in a column headed `Titel`.
- **Alber** — two `<NAME>` entries, the historical-name case (§6.2).

The figures asserted for the *full* dump — 4 614 MPs, 635 WP21 mandate rows
reconciling to exactly 630 on the day of the sampled ballot, 628/630 name
matches — were measured before trimming and reproduce the research exactly.
"""

from __future__ import annotations

import datetime as dt

import pytest

from bundestrack.api.stammdaten import StammdatenClient
from bundestrack.models.stammdaten import (
    CHAIR_ROLES,
    MP,
    CommitteeMembership,
    Mandate,
    MPName,
    NameIndex,
    StammdatenDump,
    fold_name,
    parse_german_date,
)
from tests.conftest import fixture_bytes


@pytest.fixture(scope="module")
def dump():
    return StammdatenClient.parse_zip(fixture_bytes("stammdaten", "MdB-Stammdaten-excerpt.zip"))


# --- parsing ---------------------------------------------------------------


def test_the_version_is_the_dumps_change_token(dump) -> None:
    # A Unix timestamp (§6.2) — the cheapest way to tell whether 15 MB of XML is
    # worth re-parsing.
    assert dump.version == "1777449783"
    assert dt.datetime.fromtimestamp(int(dump.version), tz=dt.UTC).year == 2026


def test_empty_elements_become_none_rather_than_empty_strings(dump) -> None:
    """§6.2: every element is always emitted, empty when unset.

    `<ORTSZUSATZ/>` is how this source says "no value", so it must not survive
    as `""` — a falsy string still joins differently from a missing one.
    """
    bilger = next(m for m in dump.mps if m.id == "11004011")
    name = bilger.current_name

    assert name.ortszusatz is None
    assert name.praefix is None
    assert name.nachname == "Bilger"


def test_dates_parse_from_the_german_format(dump) -> None:
    bilger = next(m for m in dump.mps if m.id == "11004011")
    assert bilger.geburtsdatum == dt.date(1979, 2, 16)


@pytest.mark.parametrize(
    ("value", "expected"),
    [("27.10.2009", dt.date(2009, 10, 27)), ("", None), (None, None), ("   ", None)],
)
def test_german_dates_treat_blank_as_absent(value, expected) -> None:
    assert parse_german_date(value) == expected


def test_the_current_name_is_the_one_with_an_open_history(dump) -> None:
    # 267 MDBs have more than one name — marriage, a forename change, an
    # acquired doctorate (§6.2).
    alber = next(m for m in dump.mps if len(m.names) > 1)

    assert alber.current_name.is_current
    assert alber.current_name.akad_titel == "Prof. Dr."
    assert any(not n.is_current for n in alber.names)


# --- the roster ------------------------------------------------------------


def test_a_mandate_knows_whether_it_was_serving_on_a_date(dump) -> None:
    """The operation that reconciles 635 mandate rows to 630 seats (§6.2).

    Five WP21 MPs departed mid-period and five joined late; only a date can tell
    them apart, which is why an open end date must stay distinguishable from a
    set one.
    """
    mandate = Mandate(
        wahlperiode=21, start_date=dt.date(2025, 3, 25), end_date=dt.date(2026, 1, 31)
    )
    assert mandate.was_serving_on(dt.date(2025, 6, 1))
    assert not mandate.was_serving_on(dt.date(2026, 7, 10))
    assert not mandate.was_serving_on(dt.date(2025, 1, 1))

    serving = Mandate(wahlperiode=21, start_date=dt.date(2025, 3, 25))
    assert serving.was_serving_on(dt.date(2026, 7, 10))


def test_the_roster_is_scoped_to_a_period(dump) -> None:
    assert dump.for_wahlperiode(21)
    assert all(mp.served_in(21) for mp in dump.for_wahlperiode(21))


def test_the_mandate_carries_the_constituency_and_election_method(dump) -> None:
    bilger = next(m for m in dump.mps if m.id == "11004011")
    mandate = bilger.mandate_for(21)

    assert mandate.mandatsart in {"Direktwahl", "Landesliste"}
    assert mandate.wahlperiode == 21


# --- committees ------------------------------------------------------------


def test_a_committee_chair_is_counted_once_not_twice(dump) -> None:
    """§6.3: a chair appears as `Vorsitzender` *and* `Ordentliches Mitglied`.

    Verified here on Laschet (Auswärtiger Ausschuss) — deduplicating on
    `(committee, start date)` is what stops every chair counting as two seats.
    """
    laschet = next(m for m in dump.mps if m.id == "11002718")
    mandate = laschet.mandate_for(21)

    raw = [i for i in mandate.institutions if i.is_committee]
    assert len(raw) == 2, "the fixture keeps both listings"
    assert {i.role for i in raw} == {"Vorsitzender", "Ordentliches Mitglied"}
    assert len(mandate.committees()) == 1


def test_the_surviving_listing_of_a_chair_is_the_chair_role(dump) -> None:
    """ENG-363: the dedup used to keep whichever role sorted first, and
    `Ordentliches Mitglied` sorts before `Vorsitzender` — so 48 of 49 chair
    roles in the 2026-04-29 dump were stored as plain seats.
    """
    laschet = next(m for m in dump.mps if m.id == "11002718")
    (seat,) = laschet.mandate_for(21).committees()

    assert seat.role == "Vorsitzender"
    assert seat.is_chair


def _seat(role: str | None, *, name: str = "Haushaltsausschuss") -> CommitteeMembership:
    return CommitteeMembership(
        kind="Ausschuss", name=name, role=role, start_date=dt.date(2025, 5, 21)
    )


@pytest.mark.parametrize(
    ("listed", "kept"),
    [
        # Both genders, spelled as `FKT_LANG` spells them in the real dump.
        (["Ordentliches Mitglied", "Vorsitzender"], "Vorsitzender"),
        (["Ordentliches Mitglied", "Vorsitzende"], "Vorsitzende"),
        (
            ["Ordentliches Mitglied", "Stellvertretender Vorsitzender"],
            "Stellvertretender Vorsitzender",
        ),
        (["Ordentliches Mitglied", "Stellvertretende Vorsitzende"], "Stellvertretende Vorsitzende"),
        # Three listings of one seat occur 5 times in WP21: chair beats Obmann.
        (["Obmann", "Ordentliches Mitglied", "Vorsitzender"], "Vorsitzender"),
        (
            ["Obmann", "Ordentliches Mitglied", "Stellvertretender Vorsitzender"],
            "Stellvertretender Vorsitzender",
        ),
        (["Obmann", "Ordentliches Mitglied"], "Obmann"),
        (["Obfrau", "Ordentliches Mitglied"], "Obfrau"),
        (["Ordentliches Mitglied", "Stellvertretendes Mitglied"], "Ordentliches Mitglied"),
        # Seen once each in WP21: a chair also listed as a substitute.
        (["Stellvertretendes Mitglied", "Vorsitzender"], "Vorsitzender"),
        (
            ["Stellvertretende Vorsitzende", "Stellvertretendes Mitglied"],
            "Stellvertretende Vorsitzende",
        ),
    ],
)
def test_the_most_senior_role_survives_deduplication(listed: list[str], kept: str) -> None:
    # Every input order, so the outcome cannot depend on the order of the XML.
    for ordering in (listed, list(reversed(listed))):
        mandate = Mandate(wahlperiode=21, institutions=[_seat(role) for role in ordering])
        (seat,) = mandate.committees()
        assert seat.role == kept


def test_an_unknown_role_ranks_below_every_known_one() -> None:
    mandate = Mandate(
        wahlperiode=21,
        institutions=[
            _seat("Beratendes Mitglied (§ 57 Abs 2 GOBT)"),
            _seat("Stellvertretendes Mitglied"),
        ],
    )
    (seat,) = mandate.committees()
    assert seat.role == "Stellvertretendes Mitglied"


def test_one_seat_per_committee_when_listed_under_two_start_dates() -> None:
    """Convex keys a seat on `(MP, period, committee)`, so two listings of one
    committee would overwrite each other. The real shape of bt-11003142 on the
    2026-04-29 dump: Obmann from 7 Oct, also a substitute from 4 Nov."""
    name = "UA Krisenprävention"
    for ordering in ((0, 1), (1, 0)):
        listings = [
            CommitteeMembership(
                kind="Unterausschuss", name=name, role="Obmann", start_date=dt.date(2025, 10, 7)
            ),
            CommitteeMembership(
                kind="Unterausschuss",
                name=name,
                role="Stellvertretendes Mitglied",
                start_date=dt.date(2025, 11, 4),
            ),
        ]
        mandate = Mandate(wahlperiode=21, institutions=[listings[i] for i in ordering])
        (seat,) = mandate.committees()
        assert seat.role == "Obmann"
        assert seat.start_date == dt.date(2025, 10, 7)


def test_a_seat_still_held_beats_an_ended_senior_one() -> None:
    ended_chair = CommitteeMembership(
        kind="Ausschuss",
        name="Haushaltsausschuss",
        role="Vorsitzender",
        start_date=dt.date(2025, 5, 21),
        end_date=dt.date(2025, 12, 15),
    )
    current = CommitteeMembership(
        kind="Ausschuss",
        name="Haushaltsausschuss",
        role="Stellvertretendes Mitglied",
        start_date=dt.date(2026, 3, 24),
    )
    (seat,) = Mandate(wahlperiode=21, institutions=[ended_chair, current]).committees()
    assert seat is current


def test_chair_roles_are_the_chairs_and_deputies_of_both_genders() -> None:
    assert {
        "Vorsitzender",
        "Vorsitzende",
        "Stellvertretender Vorsitzender",
        "Stellvertretende Vorsitzende",
    } == CHAIR_ROLES
    assert not _seat("Obfrau").is_chair
    assert not _seat(None).is_chair


def test_deduplication_is_deterministic(dump) -> None:
    # Re-ingesting the same dump must not rewrite the stored role each time.
    laschet = next(m for m in dump.mps if m.id == "11002718")
    mandate = laschet.mandate_for(21)

    first = [(c.name, c.role) for c in mandate.committees()]
    assert first == [(c.name, c.role) for c in mandate.committees()]


def test_substitute_seats_are_distinguishable_from_full_ones(dump) -> None:
    # §6.3: the source separates them cleanly, which is what lets scoring avoid
    # crediting a `Stellvertretendes Mitglied` as much as a full member.
    stetten = next(m for m in dump.mps if m.id == "11003639")
    committees = stetten.mandate_for(21).committees()

    assert any(not c.is_full_member for c in committees)
    assert any(c.is_full_member for c in committees)


def test_parliamentary_groups_are_not_counted_as_committees(dump) -> None:
    # `Parlamentariergruppen` records leadership only, never membership (§6.3),
    # and `Fraktion/Gruppe` is a party group, not a committee.
    for mp in dump.mps:
        for mandate in mp.mandates:
            kinds = {c.kind for c in mandate.committees()}
            assert "Fraktion/Gruppe" not in kinds
            assert "Parlamentariergruppen" not in kinds


def test_committee_dates_are_day_level(dump) -> None:
    # Finer than anything DIP offers, whose `person_roles` has no dates at all
    # (§6.1) — this is what makes a mid-period committee change representable.
    laschet = next(m for m in dump.mps if m.id == "11002718")
    seat = laschet.mandate_for(21).committees()[0]

    assert seat.start_date == dt.date(2025, 5, 21)
    assert seat.end_date is None  # still serving


def test_the_fraktion_is_the_long_form_stammdaten_publishes(dump) -> None:
    # ⚠ §6.4: the vote sheets and DIP both say `CDU/CSU`. The pipeline needs an
    # explicit mapping, and it cannot build one without knowing they differ.
    bilger = next(m for m in dump.mps if m.id == "11004011")
    fraktion = bilger.mandate_for(21).fraktion()

    assert fraktion and fraktion.startswith("Fraktion der")
    assert fraktion != "CDU/CSU"


# --- the name join ---------------------------------------------------------


def test_diacritics_fold_so_the_two_official_sources_agree() -> None:
    """§7.2: DIP has `Özoguz` where Stammdaten has `Özoğuz`.

    Folding lifts the DIP↔Stammdaten match rate from 98.6 % to 99.1 %.
    """
    assert fold_name("Özoğuz") == fold_name("Özoguz")
    assert fold_name("Ahmetović") == fold_name("Ahmetovic")
    assert fold_name("Salihović") == fold_name("Salihovic")
    # `ß` has no combining form, so NFD alone would leave these different.
    assert fold_name("Strauß") == fold_name("Strauss")
    assert fold_name(None) == ""


def test_an_ortszusatz_is_not_wrapped_in_a_second_pair_of_parentheses() -> None:
    """One of the two causes of the naive join's 21/630 failures (§7.1).

    `ORTSZUSATZ` is published as `(Fulda)`, so `f"{nachname} ({ortszusatz})"`
    produces `Brand ((Fulda))` and matches nothing.
    """
    name = MPName(nachname="Brand", vorname="Michael", ortszusatz="(Fulda)")

    assert "Brand (Fulda)" in name.surname_variants()
    assert not any("((" in v for v in name.surname_variants())


def test_name_particles_are_indexed_as_surname_prefixes() -> None:
    # The other cause: the sheet files `von`/`van`/`de` under a column headed
    # `Titel` and splits them off the surname; Stammdaten may not.
    name = MPName(nachname="Stetten", vorname="Christian", adel="Frhr.", praefix="von")
    variants = name.surname_variants()

    assert "Stetten" in variants
    assert "von Stetten" in variants
    assert "Frhr. von Stetten" in variants


def test_the_index_resolves_every_kind_of_printed_name(dump) -> None:
    index = NameIndex(dump, wahlperiode=21)

    assert index.lookup("Bilger", "Steffen") == "11004011"
    assert index.lookup("Heil (Peine)", "Hubertus") == "11003142"
    assert index.lookup("Stetten", "Christian", "Frhr. von") == "11003639"


def test_historical_names_are_indexed_too(dump) -> None:
    # A ballot printed under a former name must still match (§6.2).
    index = NameIndex(dump)
    alber = next(m for m in dump.mps if len(m.names) > 1)

    for name in alber.names:
        assert index.lookup(name.nachname, name.vorname) == alber.id


def test_a_forename_ending_in_middle_initials_matches_either_spelling() -> None:
    """GAP-027: `Hoffmann, Philip M. A.` and `Giersch, Alexis L.` were
    permanently unenrichable.

    Stammdaten stores the initials; the source that prints only the first given
    name does not, and the two are the same human. Both spellings are indexed —
    from the stored side, so the strict form keeps working for a source that
    does print them in full.

    Measured against the live dump: exactly two WP21 forenames end in initials,
    and indexing both spellings introduces **no** ambiguous key in WP18–21.
    """
    roster = StammdatenDump(
        mps=[
            MP(
                id="11005487",
                names=[MPName(nachname="Hoffmann", vorname="Philip M. A.")],
                mandates=[Mandate(wahlperiode=21)],
            )
        ]
    )
    index = NameIndex(roster, wahlperiode=21)

    assert index.lookup("Hoffmann", "Philip") == "11005487"
    # …and the stored spelling still resolves, which is the half a normalise-
    # the-query fix would have broken.
    assert index.lookup("Hoffmann", "Philip M. A.") == "11005487"


def test_a_second_given_name_is_not_mistaken_for_an_initial() -> None:
    """The reason the pattern requires a period and an anchor.

    `Anna Maria` and `Anna` are different people's names, not two spellings of
    one. A rule that stripped any trailing token would merge them, and a
    wrongly-merged name resolves to a real MP who is the wrong human — which is
    the failure mode §7.1 says is worse than a gap, because nothing downstream
    can detect it.
    """
    roster = StammdatenDump(
        mps=[
            MP(
                id="11000001",
                names=[MPName(nachname="Schmidt", vorname="Anna Maria")],
                mandates=[Mandate(wahlperiode=21)],
            ),
            # A forename that *begins* with an initial: the anchor is what stops
            # the pattern eating it and leaving an empty key.
            MP(
                id="11000002",
                names=[MPName(nachname="Weber", vorname="A. Beatrix")],
                mandates=[Mandate(wahlperiode=21)],
            ),
        ]
    )
    index = NameIndex(roster, wahlperiode=21)

    assert index.lookup("Schmidt", "Anna") is None
    assert index.lookup("Schmidt", "Anna Maria") == "11000001"
    assert index.lookup("Weber", "A. Beatrix") == "11000002"


def test_an_unmatched_name_returns_none_rather_than_a_guess(dump) -> None:
    # §7.3 asks for unmatched rows to be quarantined and retried on a later
    # sync, which requires the gap to be visible.
    index = NameIndex(dump, wahlperiode=21)
    assert index.lookup("Nichtvorhanden", "Niemand") is None


def test_an_ambiguous_name_is_reported_rather_than_resolved() -> None:
    """§7.2: 15 name keys are ambiguous across the corpus (three `Karl Müller`).

    A wrong MP is worse than a gap, so ambiguity returns no id — and names the
    candidates so the failure can be logged usefully.
    """
    from bundestrack.models.stammdaten import StammdatenDump

    twins = StammdatenDump(
        mps=[
            MP(
                id="11000001",
                names=[MPName(nachname="Müller", vorname="Karl")],
                mandates=[Mandate(wahlperiode=21)],
            ),
            MP(
                id="11000002",
                names=[MPName(nachname="Müller", vorname="Karl")],
                mandates=[Mandate(wahlperiode=21)],
            ),
        ]
    )
    index = NameIndex(twins, wahlperiode=21)
    match = index.resolve("Müller", "Karl")

    assert match.id is None
    assert not match.matched
    assert match.ambiguous == {"11000001", "11000002"}


def test_an_mp_the_snapshot_has_not_caught_up_with_still_matches(dump) -> None:
    """§7.3's staleness, measured: the dump records Michael Breilmann with WP20
    only although he sits in WP21, and he votes in a WP21 ballot.

    Scoped strictly, a real 630-row ballot matches 627. Falling back to the
    unscoped index recovers him — flagged `stale`, because a snapshot that is
    behind is worth re-checking, not worth sending a sitting MP to quarantine.
    """
    from bundestrack.models.stammdaten import StammdatenDump

    lagging = StammdatenDump(
        mps=[
            MP(
                id="11005032",
                names=[MPName(nachname="Breilmann", vorname="Michael")],
                mandates=[Mandate(wahlperiode=20)],  # WP21 not yet recorded
            )
        ]
    )
    match = NameIndex(lagging, wahlperiode=21).resolve("Breilmann", "Michael")

    assert match.id == "11005032"
    assert match.stale


def test_a_scoped_match_is_not_flagged_stale(dump) -> None:
    match = NameIndex(dump, wahlperiode=21).resolve("Bilger", "Steffen")

    assert match.id == "11004011"
    assert not match.stale


# --- the period window -----------------------------------------------------


def _period(wahlperiode: int, spans: list[tuple[str | None, str | None]]) -> StammdatenDump:
    """A dump of one mandate per span, for exercising the window arithmetic."""
    return StammdatenDump(
        mps=[
            MP(
                id=f"1100{index:04d}",
                names=[MPName(nachname=f"Test{index}", vorname="A")],
                mandates=[
                    Mandate(
                        wahlperiode=wahlperiode,
                        start_date=parse_german_date(start),
                        end_date=parse_german_date(end),
                    )
                ],
            )
            for index, (start, end) in enumerate(spans)
        ]
    )


def test_a_closed_period_spans_its_earliest_start_to_its_latest_end() -> None:
    """Mid-period replacements sit strictly inside the period, so the extremes
    of the mandate dates are the period itself."""
    dump = _period(
        20,
        [
            ("26.10.2021", "25.03.2025"),  # a full term
            ("14.02.2023", "25.03.2025"),  # a late replacement
            ("26.10.2021", "30.06.2024"),  # an early departure
        ],
    )

    assert dump.wahlperiode_window(20) == (dt.date(2021, 10, 26), dt.date(2025, 3, 25))


def test_an_unfinished_period_has_no_upper_bound() -> None:
    """An open `MDBWP_BIS` is someone still serving, so the period has not
    ended — and None must not be filled in with today's date, or a record
    dated tomorrow is silently excluded."""
    dump = _period(21, [("25.03.2025", None), ("25.03.2025", "01.06.2026")])

    assert dump.wahlperiode_window(21) == (dt.date(2025, 3, 25), None)


def test_a_period_the_dump_does_not_cover_has_no_window() -> None:
    # Answering with a bound here would filter a period's data down to nothing.
    assert StammdatenDump(mps=[]).wahlperiode_window(14) == (None, None)


def test_the_real_dump_gives_the_current_period_an_open_window(dump) -> None:
    start, end = dump.wahlperiode_window(21)

    assert start == dt.date(2025, 3, 25), "WP21's constitutive sitting"
    assert end is None, "WP21 has not ended"


# --- streaming -------------------------------------------------------------


def test_mps_can_be_streamed_without_holding_the_whole_dump(dump) -> None:
    # The real XML is ~15 MB, so a pipeline stage that transforms and posts as
    # it goes should not have to build 4 614 models first.
    import zipfile
    from io import BytesIO

    archive = zipfile.ZipFile(BytesIO(fixture_bytes("stammdaten", "MdB-Stammdaten-excerpt.zip")))
    xml = archive.read("MDB_STAMMDATEN.XML")

    streamed = list(StammdatenClient.iter_mps(xml))
    assert [m.id for m in streamed] == [m.id for m in dump.mps]
