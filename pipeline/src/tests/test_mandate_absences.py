"""Documented absences from the mandate: the reviewed file and its replay."""

from __future__ import annotations

from datetime import date

import pytest

from bundestrack.models.stammdaten import MP, Mandate, MPName, StammdatenDump
from bundestrack.pipeline.join import MPResolver
from bundestrack.pipeline.mandate_absences import (
    absence_payloads,
    load_absences,
    validate_absences,
)
from bundestrack.pipeline.sync import OPTIONAL_STAGES, refresh_mandate_absences
from tests.test_pipeline_sync import build


def _dump() -> StammdatenDump:
    def member(stammdaten_id: str, last: str, first: str) -> MP:
        return MP(
            id=stammdaten_id,
            names=[MPName(nachname=last, vorname=first)],
            mandates=[Mandate(wahlperiode=21, start_date=date(2025, 3, 25))],
        )

    return StammdatenDump(
        version="1777449783",
        mps=[member("11005595", "Trabert", "Gerhard"), member("11004724", "Gauland", "Alexander")],
    )


def _source(**broken) -> dict:
    return {
        "url": "https://example.org/a",
        "publisher": "P",
        "title": "T",
        "date": "2026-01-01",
        **broken,
    }


def _entry(**broken) -> dict:
    return {
        "stammdatenId": "1",
        "name": "X",
        "reasonCategory": "health",
        "extent": "full",
        "startDate": "2025-03-25",
        "endDate": None,
        "selfReported": False,
        "reason": {"de": "Grund", "en": "Reason"},
        "source": "s",
        **broken,
    }


def test_the_checked_in_file_is_valid_and_every_entry_is_sourced() -> None:
    data = load_absences()
    wp21 = data["periods"]["21"]
    assert {entry["name"] for entry in wp21} == {
        "Gerhard Trabert",
        "Sieghard Knodel",
        "Alexander Gauland",
    }
    trabert = next(entry for entry in wp21 if entry["name"] == "Gerhard Trabert")
    assert trabert["extent"] == "full"
    assert trabert["endDate"] is None
    assert data["sources"][trabert["source"]]["url"].startswith("https://www.die-linke.de/")
    # Knodel's reason is his own statement, and says so.
    assert all(e["selfReported"] for e in wp21 if e["name"] == "Sieghard Knodel")


@pytest.mark.parametrize(
    ("entry", "source", "message"),
    [
        (_entry(reasonCategory="lazy"), _source(), "unknown reasonCategory"),
        (_entry(extent="most"), _source(), "unknown extent"),
        (_entry(reason={"de": "Grund"}), _source(), "'en' text"),
        (_entry(selfReported=None), _source(), "selfReported"),
        (_entry(endDate="2025-01-01"), _source(), "before startDate"),
        (_entry(source="nope"), _source(), "not declared"),
        (_entry(), _source(url="http://example.org"), "https"),
        (_entry(), _source(date=""), "without a date"),
    ],
)
def test_a_malformed_entry_is_refused(entry: dict, source: dict, message: str) -> None:
    data = {"sources": {"s": source}, "periods": {"21": [entry]}}
    with pytest.raises(ValueError, match=message):
        validate_absences(data)


def test_payloads_carry_reason_and_source_and_skip_unknown_members() -> None:
    resolver = MPResolver(_dump(), 21)
    rows, merge = absence_payloads(resolver, 21)
    by_id = {row["mpInternalId"]: row for row in rows}
    trabert = by_id["bt-11005595"]
    assert trabert["reasonCategory"] == "health"
    assert trabert["reasonDe"].startswith("Gesundheitliche Gründe")
    assert trabert["reasonEn"].startswith("Health")
    assert trabert["sourcePublisher"] == "Die Linke"
    assert trabert["sourceDate"] == "2025-08-19"
    assert "bt-11004724" in by_id
    # Knodel is not on this fixture roster: reported, not posted.
    assert merge.skipped_not_on_roster == ["11005500", "11005500"]


def test_the_absences_command_posts_one_whole_period(tmp_path) -> None:
    pipeline, loader = build(tmp_path=tmp_path)
    pipeline.stammdaten = type(
        "S", (), {"fetch": lambda self: _dump(), "close": lambda self: None}
    )()

    report = refresh_mandate_absences(21, pipeline=pipeline)

    assert report.ok, report.summary()
    (payload,) = loader.posted("mandate-absences")
    assert payload["wahlperiode"] == 21
    assert {row["mpInternalId"] for row in payload["absences"]} == {"bt-11005595", "bt-11004724"}
    assert "mandate-absences" in OPTIONAL_STAGES


def test_an_empty_period_still_posts_so_removed_entries_leave(tmp_path) -> None:
    pipeline, loader = build(tmp_path=tmp_path)
    wp22 = StammdatenDump(
        version="1",
        mps=[
            MP(
                id="11005595",
                names=[MPName(nachname="Trabert", vorname="Gerhard")],
                mandates=[Mandate(wahlperiode=22, start_date=date(2029, 3, 25))],
            )
        ],
    )
    pipeline.stammdaten = type("S", (), {"fetch": lambda self: wp22, "close": lambda self: None})()
    # WP22 has no entries in the file: the post is an empty replace, not skipped.
    pipeline.wahlperiode = 22
    refresh_mandate_absences(22, pipeline=pipeline)
    (payload,) = loader.posted("mandate-absences")
    assert payload == {"wahlperiode": 22, "absences": []}
