"""Documented absences from the mandate, with a reason and a source.

The vote sheets publish statutory maternity leave per ballot (`Bemerkung`),
and the score already excuses those ballots. They publish nothing else: a
member who cannot take up the mandate after several strokes, or who attends
only during chemotherapy, is simply "nicht abgegeben" on every sheet. The
site would rank them at the bottom with no reason.

`mandate_absences.json`, beside this module, is the checked-in list of such
absences — the pattern `government_offices.json` set (an `asOf`, a `sources`
map, entries per period keyed by Stammdaten id). Every entry is a claim about
a real person's health or family, so the file is the review step: no entry
without a public source, a date, and a reason as the source states it. The
pipeline only replays it (`bundestrack absences`), it never infers one.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import date
from importlib import resources
from typing import Any

#: The override file, beside this module so the editable install and any built
#: wheel carry it.
ABSENCES_RESOURCE = "mandate_absences.json"

#: `absenceReasonCategory` in webapp/convex/schema.ts.
REASON_CATEGORIES = frozenset({"health", "parental_leave", "other"})

#: `full`: the mandate is not exercised at all. `partial`: in part only.
EXTENTS = frozenset({"full", "partial"})


@dataclass
class AbsenceMerge:
    """What the merge did, for the stage report."""

    absences: int = 0
    skipped_not_on_roster: list[str] = field(default_factory=list)

    def summary(self) -> str:
        text = f"{self.absences} documented absences"
        if self.skipped_not_on_roster:
            text += f"; {len(self.skipped_not_on_roster)} entries name no roster MP"
        return text


def load_absences() -> dict[str, Any]:
    """The checked-in absence file, parsed and validated."""
    text = resources.files(__package__).joinpath(ABSENCES_RESOURCE).read_text("utf-8")
    data = json.loads(text)
    validate_absences(data)
    return data


def validate_absences(data: dict[str, Any]) -> None:
    """Reject a malformed absence file loudly, before anything is posted.

    Stricter than the office file on purpose: an entry here says why a named
    person is absent, so a missing reason, language, date or https source is
    refused rather than defaulted.
    """
    sources = data.get("sources", {})
    for key, source in sources.items():
        for required in ("url", "publisher", "title", "date"):
            if not source.get(required):
                raise ValueError(f"source {key!r} without a {required}")
        if not str(source["url"]).startswith("https://"):
            raise ValueError(f"source {key!r}: url must be https")
        date.fromisoformat(source["date"])
    for period, entries in data.get("periods", {}).items():
        int(period)  # a non-numeric key is a typo, not a period
        for entry in entries:
            where = f"WP{period} {entry.get('name', entry.get('stammdatenId'))}"
            if not entry.get("stammdatenId"):
                raise ValueError(f"{where}: absence without a stammdatenId")
            if entry.get("reasonCategory") not in REASON_CATEGORIES:
                raise ValueError(f"{where}: unknown reasonCategory {entry.get('reasonCategory')!r}")
            if entry.get("extent") not in EXTENTS:
                raise ValueError(f"{where}: unknown extent {entry.get('extent')!r}")
            if not isinstance(entry.get("selfReported"), bool):
                raise ValueError(f"{where}: selfReported must be true or false")
            for language in ("de", "en"):
                if not (entry.get("reason") or {}).get(language):
                    raise ValueError(f"{where}: reason without a {language!r} text")
            start = date.fromisoformat(entry["startDate"])
            end = entry.get("endDate")
            if end is not None and date.fromisoformat(end) < start:
                raise ValueError(f"{where}: endDate {end} before startDate {start}")
            if entry.get("source") not in sources:
                raise ValueError(f"{where}: source {entry.get('source')!r} is not declared")


def absence_payloads(
    resolver: Any,
    wahlperiode: int,
    *,
    absences: dict[str, Any] | None = None,
) -> tuple[list[dict], AbsenceMerge]:
    """The file's entries for one period, as `mandateAbsenceInput` rows.

    An entry naming someone not on this period's roster is skipped and
    reported: Convex would reject it, and one bad row must not fail the whole
    replace.
    """
    absences = absences if absences is not None else load_absences()
    sources: dict[str, dict] = absences.get("sources", {})
    report = AbsenceMerge()
    on_roster = resolver.internal_ids()
    rows: list[dict] = []
    for entry in absences.get("periods", {}).get(str(wahlperiode), []):
        internal = resolver.from_stammdaten_id(entry["stammdatenId"])
        if internal is None or internal not in on_roster:
            report.skipped_not_on_roster.append(entry["stammdatenId"])
            continue
        source = sources[entry["source"]]
        rows.append(
            {
                "mpInternalId": internal,
                "wahlperiode": wahlperiode,
                "reasonCategory": entry["reasonCategory"],
                "extent": entry["extent"],
                "startDate": entry["startDate"],
                "endDate": entry.get("endDate"),
                "selfReported": entry["selfReported"],
                "reasonDe": entry["reason"]["de"],
                "reasonEn": entry["reason"]["en"],
                "sourceUrl": source["url"],
                "sourcePublisher": source["publisher"],
                "sourceTitle": source["title"],
                "sourceDate": source["date"],
            }
        )
    report.absences = len(rows)
    rows.sort(key=lambda row: (row["startDate"], row["mpInternalId"]))
    return rows, report
