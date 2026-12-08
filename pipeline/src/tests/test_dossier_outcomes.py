"""Documented contributions and outcomes (ENG-371): parsing and classification.

The fixture `dip/dossier_outcomes.json` is real WP21 data, trimmed from the
impact research's request log (report-impact.md §1–§3, captured 2026-12-07):

- 322244 — coalition tax bill 21/323, adopted in committee form and promulgated
  in BGBl I 2025, 161. Its report 21/629 names a Green and a CDU/CSU rapporteur
  and covers two further dossiers.
- 322242 — AfD bill 21/331: an opposition amendment rejected, then the bill.
- 339653 — Green motion 21/8152, adopted as filed.
- 322800 — a motion defeated by *adopting the recommendation to reject it* —
  the case this whole classifier exists for (relabelled, see its test).
- 321721, 330644 — an amendment decided beside the main vote.
- 341850 — Kleine Anfrage 21/9305 and the government's answer 21/9581.

Nothing here touches the network.
"""

from __future__ import annotations

import pytest

from bundestrack.api.stammdaten import StammdatenClient
from bundestrack.models.dip import Aktivitaet, Person, Vorgang, Vorgangsposition
from bundestrack.pipeline import transform
from bundestrack.pipeline.join import MPResolver
from tests.conftest import fixture_bytes, fixture_json

WP = 21


def _fixture() -> dict:
    return fixture_json("dip", "dossier_outcomes.json")


def vorgang(vorgang_id: str) -> Vorgang:
    (doc,) = [v for v in _fixture()["vorgaenge"] if v["id"] == vorgang_id]
    return Vorgang.model_validate(doc)


def positions(vorgang_id: str) -> list[Vorgangsposition]:
    return [
        Vorgangsposition.model_validate(p)
        for p in _fixture()["positionen"]
        if p["vorgang_id"] == vorgang_id
    ]


def aktivitaeten() -> list[Aktivitaet]:
    return [Aktivitaet.model_validate(a) for a in _fixture()["aktivitaeten"]]


def decisions(vorgang_id: str) -> list[dict]:
    events = transform.dossier_event_payloads(positions(vorgang_id), wahlperiode=WP)
    return [e for e in events if e["kind"] == "decision"]


# --- classify_decision ----------------------------------------------------


@pytest.mark.parametrize(
    ("tenor", "note", "expected"),
    [
        ("Annahme der Vorlage", None, "adopted"),
        ("Annahme der Vorlage", "einstimmig", "adopted"),
        ("Annahme", None, "adopted"),
        ("Annahme in Ausschussfassung", None, "adoptedAmended"),
        ("Annahme der Vorlage in geänderter Fassung", "527:18:23", "adoptedAmended"),
        ("Ablehnung der Vorlage", None, "rejected"),
        (
            "Ablehnung der Vorlage",
            "450:146:1 (Annahme der Beschlussempfehlung auf Ablehnung)",
            "rejectedOnRecommendation",
        ),
        ("Annahme der Beschlussempfehlung auf Ablehnung", None, "rejectedOnRecommendation"),
        ("Annahme der Beschlussempfehlung", None, "recommendationAdopted"),
        ("Beschlussempfehlung angenommen", None, "recommendationAdopted"),
        ("Überweisung", None, "referred"),
        ("Zustimmung", None, "adopted"),
    ],
)
def test_a_dossier_decision_says_what_the_record_says(tenor, note, expected) -> None:
    assert transform.classify_decision(tenor, note) == expected


def test_adopting_a_recommendation_to_reject_is_never_an_adoption() -> None:
    """The defeat DIP spells with the word `Annahme` in it.

    A substring rule that looked for "Annahme" would publish this defeated
    motion as passed. The remark is what names the recommendation, so it is
    read; the tenor alone would only say "rejected".
    """
    outcome = transform.classify_decision(
        "Ablehnung der Vorlage", "Annahme der Beschlussempfehlung auf Ablehnung"
    )
    assert outcome == "rejectedOnRecommendation"
    assert "adopt" not in outcome


@pytest.mark.parametrize(
    "tenor",
    [
        "Ablehnung des Änderungsantrags",
        "Annahme des Änderungsantrags",
        "Annahme einer Entschließung",
        "Ablehnung Geschäftsordnungsantrag",
        "Änderung des Überweisungsbeschlusses",
        "Zurückverweisung",
        "Stellungnahme",
        "Absetzung von TO",
        "kein Antrag auf Einberufung des Vermittlungsausschusses",
        "",
        None,
        "Erledigt durch Ende der Wahlperiode",
        # Consent *refused* — it contains `Zustimmung`, and must not read as
        # adopted (impact-data, Gesetzgebung, zuordnung BR).
        "Versagung der Zustimmung",
    ],
)
def test_a_decision_about_something_else_is_not_the_dossiers_outcome(tenor) -> None:
    # An amendment or a resolution decided beside the bill is a real decision,
    # but not this dossier's: "amendment rejected" must not read as "bill
    # rejected". And an unknown tenor stays unknown — no inference.
    assert transform.classify_decision(tenor, None) is None


@pytest.mark.parametrize(
    ("tenor", "note"),
    [
        ("Ablehnung der Beschlussempfehlung", None),
        ("Ablehnung der Beschlussempfehlung auf Ablehnung", None),
        ("Beschlussempfehlung abgelehnt", None),
        ("Beschlussempfehlung nicht angenommen", None),
        # Naming the recommendation without saying it was adopted.
        ("Beschlussempfehlung", "auf Ablehnung"),
    ],
)
def test_a_refused_recommendation_says_nothing_about_the_motion(tenor, note) -> None:
    """Rejecting the committee's recommendation is not rejecting the motion.

    If the committee recommended rejection, refusing that recommendation
    leans the other way; the record does not say which, so it stays unknown
    instead of being read as `rejectedOnRecommendation`.
    """
    assert transform.classify_decision(tenor, note) is None


def test_a_rejection_is_on_recommendation_only_if_the_recommendation_was_adopted() -> None:
    assert (
        transform.classify_decision("Ablehnung der Vorlage", "Ablehnung der Beschlussempfehlung")
        == "rejected"
    )
    assert (
        transform.classify_decision(
            "Ablehnung der Vorlage", "Annahme der Beschlussempfehlung auf Ablehnung"
        )
        == "rejectedOnRecommendation"
    )


# --- events from real positions --------------------------------------------


def test_the_amendment_vote_beside_the_bill_does_not_become_its_outcome() -> None:
    (decision,) = [d for d in decisions("322242") if d["stage"] == "2. Beratung"]
    assert decision["outcome"] == "rejected"
    assert decision["targetDocuments"] == "21/331", "the bill, not amendment 21/7031"


def test_a_defeat_by_recommendation_is_recorded_as_one() -> None:
    # 322800 is filed as an Untersuchungsausschuss, a type this section does
    # not cover; its steps are the one recorded instance of this tenor/remark
    # pair, so they are relabelled `Antrag` — the type the pair applies to.
    steps = [p.model_copy(update={"vorgangstyp": "Antrag"}) for p in positions("322800")]
    events = transform.dossier_event_payloads(steps, wahlperiode=WP)
    final = [e for e in events if e["kind"] == "decision" and e["outcome"] != "referred"]
    (decision,) = final
    assert decision["outcome"] == "rejectedOnRecommendation"
    assert decision["tenor"] == "Ablehnung der Vorlage"
    assert "Beschlussempfehlung auf Ablehnung" in decision["note"]


def test_an_adopted_amendment_and_the_amended_motion_stay_apart() -> None:
    # NIPT motion 21/3873: the named amendment 21/8475 is adopted, then the
    # motion in amended form. Only the second is the dossier's outcome.
    final = [d for d in decisions("330644") if d["outcome"] != "referred"]
    (decision,) = final
    assert decision["outcome"] == "adoptedAmended"
    assert decision["targetDocuments"] == "21/3873, 21/8475"


def test_second_and_third_reading_are_two_dated_events_not_one_flag() -> None:
    readings = [d for d in decisions("322244") if d["outcome"] == "adoptedAmended"]
    assert {d["stage"] for d in readings} == {"2. Beratung", "3. Beratung"}
    assert {d["date"] for d in readings} == {"2025-06-26"}
    assert len({d["eventKey"] for d in readings}) == 2


def test_bundesrat_steps_are_not_bundestag_events() -> None:
    events = list(transform.dossier_event_payloads(positions("322244"), wahlperiode=WP))
    stages = {e["stage"] for e in events}
    assert "Durchgang" not in stages
    assert not any("281/25" in (e["documentNumber"] or "") for e in events)


def test_the_paper_trail_is_dated_and_linked() -> None:
    events = list(transform.dossier_event_payloads(positions("322244"), wahlperiode=WP))
    kinds = {e["kind"]: e for e in events if e["kind"] != "decision"}
    assert kinds["filed"]["documentNumber"] == "21/323"
    assert kinds["filed"]["sourceUrl"] == "https://dserver.bundestag.de/btd/21/003/2100323.pdf"
    assert kinds["recommendation"]["documentNumber"] == "21/629"
    assert kinds["recommendation"]["date"] == "2025-06-25"


def test_an_inquiry_answer_is_an_event_of_its_own() -> None:
    events = list(transform.dossier_event_payloads(positions("341850"), wahlperiode=WP))
    (answer,) = [e for e in events if e["kind"] == "answer"]
    assert answer["documentNumber"] == "21/9581"
    assert answer["date"] == "2026-12-04"


def test_every_event_carries_every_column() -> None:
    # Convention 1 of transform.py: absent is null, never a missing key.
    keys = None
    for vid in ("322244", "322242", "341850", "330644"):
        for event in transform.dossier_event_payloads(positions(vid), wahlperiode=WP):
            keys = keys or set(event)
            assert set(event) == keys
            assert event["wahlperiode"] == WP


def test_re_reading_the_same_steps_yields_the_same_keys() -> None:
    first = [
        e["eventKey"] for e in transform.dossier_event_payloads(positions("330644"), wahlperiode=WP)
    ]
    again = [
        e["eventKey"] for e in transform.dossier_event_payloads(positions("330644"), wahlperiode=WP)
    ]
    assert first == again
    assert len(set(first)) == len(first)


# --- dossiers and promulgation ---------------------------------------------


def test_promulgation_carries_the_gazette_reference_and_its_own_date() -> None:
    (event,) = transform.promulgation_event_payloads(vorgang("322244"))
    assert event["kind"] == "promulgation"
    assert event["gazetteReference"] == "BGBl I 2025, 161"
    assert event["date"] == "2025-07-18", "the promulgation date, not the Vorgang's datum"
    assert event["sourceUrl"].startswith("https://www.recht.bund.de/")


def test_an_undated_gazette_entry_is_skipped_rather_than_backdated() -> None:
    doc = vorgang("322244").model_dump(mode="json")
    doc["verkuendung"][0]["verkuendungsdatum"] = None
    assert list(transform.promulgation_event_payloads(Vorgang.model_validate(doc))) == []


def test_a_malformed_gazette_date_costs_the_date_not_the_procedure() -> None:
    doc = vorgang("322244").model_dump(mode="json")
    doc["verkuendung"][0]["verkuendungsdatum"] = "18.07.2025"
    parsed = Vorgang.model_validate(doc)
    assert parsed.verkuendung[0].verkuendungsdatum is None
    assert list(transform.promulgation_event_payloads(parsed)) == []


def test_status_is_stored_as_observed_and_not_as_success() -> None:
    passed = transform.dossier_payload(vorgang("322244"))
    assert passed["status"] == "Verkündet"
    assert passed["initiative"] == ["Fraktion der CDU/CSU", "Fraktion der SPD"]
    assert "success" not in passed and "outcome" not in passed


def test_an_uncovered_dossier_type_is_not_a_dossier() -> None:
    doc = vorgang("339653").model_dump(mode="json")
    doc["vorgangstyp"] = "Aktuelle Stunde"
    assert transform.dossier_payload(Vorgang.model_validate(doc)) is None


# --- roles -----------------------------------------------------------------


@pytest.fixture(scope="module")
def dump():
    return StammdatenClient.parse_zip(fixture_bytes("stammdaten", "MdB-Stammdaten-excerpt.zip"))


@pytest.fixture
def resolver(dump) -> MPResolver:
    """The fixture roster, with the three people the fixture's activities name.

    The Stammdaten excerpt describes no one in the impact data, so the DIP ids
    from the real activities are linked onto two excerpt MPs. What is under test
    is the role mapping, not the crosswalk.
    """
    resolver = MPResolver(dump, WP)
    people = [("7227", "Steffen", "Bilger"), ("1599", "Hubertus", "Heil")]
    resolver.link_dip_persons(
        [
            Person.model_validate(
                {
                    "id": dip_id,
                    "vorname": vorname,
                    "nachname": nachname,
                    "typ": "Person",
                    "titel": f"{vorname} {nachname}, MdB",
                    "aktualisiert": "2026-07-24T12:03:00+02:00",
                    "wahlperiode": [WP],
                    "funktion": ["MdB"],
                }
            )
            for dip_id, vorname, nachname in people
        ]
    )
    return resolver


def test_a_rapporteur_is_named_on_every_dossier_the_report_covers(resolver) -> None:
    roles = list(transform.dossier_role_payloads(aktivitaeten(), resolver))
    beck = [r for r in roles if r["dipAktivitaetId"] == "1719664"]
    assert {r["dipVorgangId"] for r in beck} == {"322244", "322276", "322316"}
    assert {r["role"] for r in beck} == {"rapporteur"}
    assert {r["area"] for r in beck} == {"legislative"}
    assert {r["documentNumber"] for r in beck} == {"21/629"}
    assert all(r["linksTruncated"] is False for r in beck)


def test_an_unlinked_person_gets_no_role(resolver) -> None:
    roles = list(transform.dossier_role_payloads(aktivitaeten(), resolver))
    linked = {"1719664", "1719663"}
    assert {r["dipAktivitaetId"] for r in roles} <= linked


def test_the_signature_kind_must_match_the_dossier_type(resolver) -> None:
    """A motion activity under a bill's procedure is not a bill signature."""
    doc = dict(_fixture()["aktivitaeten"][3])  # a Kleine Anfrage signature
    doc["person_id"] = "7227"  # linked by the fixture; the role is under test
    assert transform._dossier_role(doc["aktivitaetsart"], "Kleine Anfrage") == "signatory"
    assert transform._dossier_role("Antrag", "Gesetzgebung") is None
    assert transform._dossier_role("Gesetzentwurf", "Gesetzgebung") == "signatory"
    # `ß` folds to `ss`: both sides must be folded, or this type loses every
    # signatory while the other three still pass.
    assert transform._dossier_role("Große Anfrage", "Große Anfrage") == "signatory"
    assert transform._dossier_role(" große anfrage ", "Große Anfrage") == "signatory"
    assert transform._dossier_role("Antrag", "Antrag") == "signatory"
    assert transform._dossier_role("Berichterstattung", "Kleine Anfrage") is None
    assert transform._dossier_role("Rede", "Antrag") is None

    (role,) = transform.dossier_role_payloads([Aktivitaet.model_validate(doc)], resolver)
    assert role["area"] == "oversight"
    assert role["dipVorgangId"] == "341850"
    assert role["documentNumber"] == "21/9305"


def test_a_major_inquiry_signature_becomes_an_oversight_role(resolver) -> None:
    doc = dict(_fixture()["aktivitaeten"][3])
    doc["person_id"] = "7227"
    doc["aktivitaetsart"] = "Große Anfrage"
    doc["vorgangsbezug"] = [
        {**doc["vorgangsbezug"][0], "vorgangstyp": "Große Anfrage"},
    ]
    (role,) = transform.dossier_role_payloads([Aktivitaet.model_validate(doc)], resolver)
    assert role["role"] == "signatory"
    assert role["area"] == "oversight"
    assert role["vorgangstyp"] == "Große Anfrage"


def test_a_truncated_reference_list_is_flagged(resolver) -> None:
    doc = dict(_fixture()["aktivitaeten"][0])
    doc["vorgangsbezug_anzahl"] = 7
    (first, *_rest) = transform.dossier_role_payloads([Aktivitaet.model_validate(doc)], resolver)
    assert first["linksTruncated"] is True


def test_a_protocol_activity_is_not_a_paper_role(resolver) -> None:
    doc = dict(_fixture()["aktivitaeten"][0])
    doc["dokumentart"] = "Plenarprotokoll"
    assert list(transform.dossier_role_payloads([Aktivitaet.model_validate(doc)], resolver)) == []


# --- wiring: the daily sync and the backfill --------------------------------


class DossierDIP:
    """DIP for the wiring tests, recording each walk's filters."""

    def __init__(self) -> None:
        fixture = _fixture()
        self.vorgaenge = [Vorgang.model_validate(v) for v in fixture["vorgaenge"]]
        self.positionen = [Vorgangsposition.model_validate(p) for p in fixture["positionen"]]
        self.aktivitaeten = aktivitaeten()
        self.calls: list[tuple[str, dict]] = []

    def close(self) -> None:
        pass

    def iter_personen(self, wahlperiode=None, **extra):
        self.calls.append(("person", extra))
        return iter(())

    def iter_aktivitaeten(self, wahlperiode=None, *, updated_since=None, **extra):
        self.calls.append(("aktivitaet", {"updated_since": updated_since, **extra}))
        return iter(self.aktivitaeten)

    def iter_vorgangspositionen(self, wahlperiode=None, *, updated_since=None, **extra):
        self.calls.append(("vorgangsposition", {"updated_since": updated_since, **extra}))
        return iter(self.positionen)

    def iter_vorgaenge(self, wahlperiode=None, *, updated_since=None, **extra):
        self.calls.append(("vorgang", {"updated_since": updated_since, **extra}))
        return iter(self.vorgaenge)

    def iter_drucksachen(self, wahlperiode=None, *, updated_since=None, **extra):
        return iter(())

    def iter_plenarprotokolle(self, wahlperiode=None, *, updated_since=None, **extra):
        return iter(())


def test_the_daily_sync_writes_the_read_model_from_walks_it_already_makes() -> None:
    from bundestrack.pipeline.sync import sync
    from tests.test_pipeline_sync import build

    dip = DossierDIP()
    pipeline, loader = build(dip=dip)
    sync(WP, pipeline=pipeline)

    # No extra DIP walk: one of each, as before this feature. The Bundesrat
    # stage's `/aktivitaet?f.zuordnung=BR` (ENG-366) is its own query, not one
    # this feature added, so it is set aside.
    walked = [
        name
        for name, filters in dip.calls
        if name != "person" and filters.get("f.zuordnung") != "BR"
    ]
    assert sorted(walked) == ["aktivitaet", "vorgang", "vorgangsposition"]

    events = [e for p in loader.posted("dossier-events") for e in p["events"]]
    kinds = {e["kind"] for e in events}
    assert {"filed", "recommendation", "decision", "answer", "promulgation"} <= kinds
    dossiers = [d for p in loader.posted("dossiers") for d in p["dossiers"]]
    assert {d["dipVorgangId"] for d in dossiers} >= {"322244", "341850", "339653"}


def test_the_backfill_walks_only_the_covered_types_and_writes_only_its_tables(tmp_path) -> None:
    from bundestrack.pipeline.state import SyncState
    from bundestrack.pipeline.sync import backfill_dossier_outcomes
    from tests.test_pipeline_sync import build

    marks = {"21:activities": "2026-11-01T00:00:00+01:00"}
    dip = DossierDIP()
    pipeline, loader = build(dip=dip, state=SyncState(watermarks=dict(marks)))

    report = backfill_dossier_outcomes(WP, pipeline=pipeline)

    assert report.ok, report.summary()
    for name, params in dip.calls:
        if name == "person":
            continue
        assert params["f.vorgangstyp"] == list(transform.DOSSIER_AREAS), name
        assert params.get("updated_since") is None, "a backfill reads the whole period"
    assert dip.calls[1][1]["f.dokumentart"] == "Drucksache"
    assert set(loader.paths) <= {"dossier-roles", "dossiers", "dossier-events"}
    assert "mps" not in loader.paths, "the roster is read, never re-posted"
    assert pipeline.state.watermarks == marks, "the daily sync's window is untouched"


def test_a_deployment_without_the_routes_costs_the_read_model_not_the_run() -> None:
    """Deploys are manual: the pipeline can reach Convex before the routes do.

    A 404 on `dossier-*` must not fail the activity, referral or motion stage
    those writes ride on — they are core, and this table is not.
    """
    from bundestrack.pipeline.load import ConvexError
    from bundestrack.pipeline.sync import sync
    from tests.test_pipeline_sync import build

    dip = DossierDIP()
    pipeline, loader = build(dip=dip)
    refused: list[str] = []
    original = loader.post

    def post(path: str, payload: dict) -> dict:
        if path.startswith("dossier"):
            refused.append(path)
            raise ConvexError(f"404 from https://example.convex.site/api/pipeline/{path}")
        return original(path, payload)

    loader.post = post  # type: ignore[method-assign]
    report = sync(WP, pipeline=pipeline)

    for name in ("activities", "committee-referrals", "motions"):
        (stage,) = [s for s in report.stages if s.name == name]
        assert stage.ok, f"{name}: {stage.error}"
    assert len(refused) == 1, "the first refusal stops the rest of the run's attempts"
    notes = [n for s in report.stages for n in s.notes if "documented-outcomes" in n]
    assert notes and "404" in notes[0]
    # …but the run does not read as clean: the host stages moved their
    # watermarks past the rows that were never written.
    (gap,) = [s for s in report.stages if s.name == "documented-outcomes"]
    assert gap.error and "backfill-dossier-outcomes --wp 21" in gap.error
    assert report.outcome == "degraded"
    assert pipeline.state.dossier_backfill_owed_since(WP) is not None


@pytest.mark.parametrize(
    "error",
    [
        "400 from https://example.convex.site/api/pipeline/dossier-roles: bad field",
        "POST https://example.convex.site/api/pipeline/dossier-roles failed after 6 attempts",
    ],
)
def test_any_refused_write_leaves_a_gap_that_outlives_the_run(error) -> None:
    """Not only a missing route: a 400 or exhausted retries is a gap too.

    The activity, referral and motion stages advance their watermarks anyway,
    so the next sync will not re-read the window. The gap has to be persisted
    and keep every later run degraded until the backfill closes it.
    """
    from bundestrack.pipeline.load import ConvexError
    from bundestrack.pipeline.sync import backfill_dossier_outcomes, sync
    from tests.test_pipeline_sync import build

    dip = DossierDIP()
    pipeline, loader = build(dip=dip)
    original = loader.post

    def post(path: str, payload: dict) -> dict:
        if path.startswith("dossier"):
            raise ConvexError(error)
        return original(path, payload)

    loader.post = post  # type: ignore[method-assign]
    first = sync(WP, pipeline=pipeline)
    assert first.outcome == "degraded"
    for name in ("activities", "committee-referrals", "motions"):
        (stage,) = [s for s in first.stages if s.name == name]
        assert stage.ok, f"{name}: {stage.error}"

    # The deployment recovers, but the next sync alone cannot refill the
    # window it skipped — so it still reports the gap.
    state = pipeline.state
    loader.post = original  # type: ignore[method-assign]
    again, _ = build(dip=DossierDIP(), state=state)
    assert sync(WP, pipeline=again).outcome == "degraded"

    # A complete backfill closes it.
    refill, _ = build(dip=DossierDIP(), state=state)
    assert backfill_dossier_outcomes(WP, pipeline=refill).ok
    assert state.dossier_backfill_owed_since(WP) is None
    after, _ = build(dip=DossierDIP(), state=state)
    report = sync(WP, pipeline=after)
    assert "documented-outcomes" not in [s.name for s in report.stages]


def test_a_failed_roles_walk_costs_only_the_roles() -> None:
    from bundestrack.pipeline.state import SyncState
    from bundestrack.pipeline.sync import backfill_dossier_outcomes
    from tests.test_pipeline_sync import build

    class BrokenActivities(DossierDIP):
        def iter_aktivitaeten(self, wahlperiode=None, *, updated_since=None, **extra):
            raise RuntimeError("DIP 503 on /aktivitaet")

    state = SyncState()
    state.owe_dossier_backfill(WP, "2026-12-01T00:00:00+00:00")
    pipeline, loader = build(dip=BrokenActivities(), state=state)
    report = backfill_dossier_outcomes(WP, pipeline=pipeline)

    stages = {s.name: s for s in report.stages}
    assert stages["dossier-roles"].error and "503" in stages["dossier-roles"].error
    assert stages["dossiers"].ok and stages["dossier-events"].ok
    assert loader.posted("dossiers") and loader.posted("dossier-events")
    assert state.dossier_backfill_owed_since(WP) is not None, "a partial refill settles nothing"
