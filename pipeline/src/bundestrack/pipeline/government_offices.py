"""Government offices and the Bundestag Präsidium, dated per MP (ENG-367).

Two sources, merged:

1. **MdB-Stammdaten** — `INSART_LANG="Ministerium"` institutions (Chancellor,
   ministers, Parlamentarische Staatssekretäre, Staatsminister) and the
   `Präsidium` entry under `Deutscher Bundestag` (President, Vice Presidents),
   each with day-level `MDBINS_VON`/`MDBINS_BIS`. ⚠ The dump lags reality: the
   2026-04-29 dump missed 14 changes against the 2026-12-07 cabinet, including
   the whole 29 July 2026 reshuffle (report-government.md §5). And it carries
   `Ministerium` entries for the **current period only** (§6.5), so WP19/WP20
   offices are absent from it entirely.
2. **The override file** — `government_offices.json` beside this module, checked
   in, dated and sourced. Each entry states which Stammdaten row it replaces (or
   that it adds one), and why.

The merge is keyed per person: when the override file names an MP for a
period, it is the **complete** office list for that MP in that period and
every Stammdaten row for them is dropped. That is what makes a portfolio swap
(Warken: BMG → BKAmt) or a role change (Amthor: PStS → Staatsminister) one
edit in the file rather than a delete-and-add pair that can drift apart.
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass, field
from datetime import date
from importlib import resources
from typing import Any

from bundestrack.models.stammdaten import MP, CommitteeMembership

logger = logging.getLogger(__name__)

#: The override file, beside this module so the editable install and any built
#: wheel carry it.
OVERRIDE_RESOURCE = "government_offices.json"

#: The kinds the Convex table accepts — `governmentOfficeKind` in
#: webapp/convex/schema.ts.
OFFICE_KINDS = frozenset(
    {
        "bundeskanzler",
        "bundesminister",
        "parlamentarischer_staatssekretaer",
        "staatsminister",
        "praesidium_praesident",
        "praesidium_vizepraesident",
    }
)

#: `FKT_LANG` → kind, for `INSART_LANG="Ministerium"`. Both genders, as the
#: dump spells them. `Bundesminister` covers the Chef des Bundeskanzleramts,
#: whom the dump records as `Bundesminister` at `Bundeskanzleramt`.
MINISTRY_ROLE_KINDS: dict[str, str] = {
    "Bundeskanzler": "bundeskanzler",
    "Bundeskanzlerin": "bundeskanzler",
    "Bundesminister": "bundesminister",
    "Bundesministerin": "bundesminister",
    "Parlamentarischer Staatssekretär": "parlamentarischer_staatssekretaer",
    "Parlamentarische Staatssekretärin": "parlamentarischer_staatssekretaer",
    "Staatsminister": "staatsminister",
    "Staatsministerin": "staatsminister",
}

#: `FKT_LANG` → kind, for the `Präsidium` institution. `Alterspräsident` is
#: absent on purpose: it presides over the constituent sitting alone and is
#: not an office in the sense the badge means.
PRAESIDIUM_ROLE_KINDS: dict[str, str] = {
    "Präsident des Deutschen Bundestages": "praesidium_praesident",
    "Präsidentin des Deutschen Bundestages": "praesidium_praesident",
    "Vizepräsident des Deutschen Bundestages": "praesidium_vizepraesident",
    "Vizepräsidentin des Deutschen Bundestages": "praesidium_vizepraesident",
}

#: Stammdaten's institution names for the Präsidium.
PRAESIDIUM_INSTITUTION = "Präsidium"
PRAESIDIUM_KIND = "Deutscher Bundestag"
MINISTRY_KIND = "Ministerium"


@dataclass
class OfficeMerge:
    """What the merge did, for the stage report."""

    from_stammdaten: int = 0
    from_override: int = 0
    overridden_mps: int = 0
    skipped_not_on_roster: list[str] = field(default_factory=list)

    def summary(self) -> str:
        text = (
            f"{self.from_stammdaten + self.from_override} offices "
            f"({self.from_stammdaten} from Stammdaten, {self.from_override} from the override "
            f"file, which replaces {self.overridden_mps} MPs' Stammdaten rows)"
        )
        if self.skipped_not_on_roster:
            text += f"; {len(self.skipped_not_on_roster)} override entries name no roster MP"
        return text


def office_kind(membership: CommitteeMembership) -> str | None:
    """The office a Stammdaten institution entry records, or None if none."""
    role = (membership.role or "").strip()
    if membership.kind == MINISTRY_KIND:
        return MINISTRY_ROLE_KINDS.get(role)
    if membership.kind == PRAESIDIUM_KIND and membership.name == PRAESIDIUM_INSTITUTION:
        return PRAESIDIUM_ROLE_KINDS.get(role)
    return None


def stammdaten_offices(mp: MP, wahlperiode: int, internal: str, version: str | None) -> list[dict]:
    """One MP's offices in one period, as the dump records them.

    Dated by the role (`FKTINS_*`) where it differs from the membership
    (`MDBINS_*`): a member can join an institution on one day and take the
    office later, and the office is what is being dated.
    """
    mandate = mp.mandate_for(wahlperiode)
    if mandate is None:
        return []
    offices = []
    for membership in mandate.institutions:
        kind = office_kind(membership)
        if kind is None:
            continue
        start = membership.role_start_date or membership.start_date
        end = membership.role_end_date or membership.end_date
        if start is None:
            continue
        offices.append(
            {
                "mpInternalId": internal,
                "wahlperiode": wahlperiode,
                "kind": kind,
                "title": (membership.role or "").strip(),
                "ministry": membership.name if membership.kind == MINISTRY_KIND else None,
                "startDate": start.isoformat(),
                "endDate": end.isoformat() if end else None,
                "source": f"stammdaten:{version or 'unknown'}",
            }
        )
    return offices


def load_overrides() -> dict[str, Any]:
    """The checked-in override file, parsed and validated."""
    text = resources.files(__package__).joinpath(OVERRIDE_RESOURCE).read_text("utf-8")
    data = json.loads(text)
    validate_overrides(data)
    return data


def validate_overrides(data: dict[str, Any]) -> None:
    """Reject a malformed override file loudly, before anything is posted.

    Every entry needs a known kind, ISO dates in order, and a source — an
    undated or unsourced office is exactly the claim this file exists to
    avoid making.
    """
    sources = data.get("sources", {})
    for period, people in data.get("periods", {}).items():
        int(period)  # a non-numeric key is a typo, not a period
        for person in people:
            if not person.get("stammdatenId"):
                raise ValueError(f"WP{period}: override entry without a stammdatenId: {person}")
            for office in person.get("offices", []):
                where = f"WP{period} {person.get('name', person['stammdatenId'])}"
                if office.get("kind") not in OFFICE_KINDS:
                    raise ValueError(f"{where}: unknown office kind {office.get('kind')!r}")
                start = date.fromisoformat(office["startDate"])
                end = office.get("endDate")
                if end is not None and date.fromisoformat(end) < start:
                    raise ValueError(f"{where}: endDate {end} before startDate {start}")
                if not office.get("title"):
                    raise ValueError(f"{where}: office without a title")
                if office.get("source") not in sources:
                    raise ValueError(f"{where}: source {office.get('source')!r} is not declared")


def merge_offices(
    resolver: Any,
    wahlperiode: int,
    *,
    version: str | None,
    overrides: dict[str, Any] | None = None,
) -> tuple[list[dict], OfficeMerge]:
    """Stammdaten offices for the roster, with the override file applied.

    An MP the override file names for this period gets exactly the file's
    offices; everyone else gets the dump's. An override entry naming someone
    not on this period's roster is skipped and reported — Convex would reject
    it, and one bad row must not fail the whole replace.
    """
    overrides = overrides if overrides is not None else load_overrides()
    sources: dict[str, dict] = overrides.get("sources", {})
    people = overrides.get("periods", {}).get(str(wahlperiode), [])
    overridden = {person["stammdatenId"]: person for person in people}
    report = OfficeMerge()
    on_roster = resolver.internal_ids()

    offices: list[dict] = []
    for mp in resolver.roster():
        internal = resolver.from_stammdaten_id(mp.id)
        if internal is None:  # pragma: no cover - `roster()` is the population
            continue
        if mp.id in overridden:
            continue
        from_dump = stammdaten_offices(mp, wahlperiode, internal, version)
        report.from_stammdaten += len(from_dump)
        offices.extend(from_dump)

    for stammdaten_id, person in overridden.items():
        internal = resolver.from_stammdaten_id(stammdaten_id)
        if internal is None or internal not in on_roster:
            report.skipped_not_on_roster.append(stammdaten_id)
            continue
        report.overridden_mps += 1
        for office in person.get("offices", []):
            source = sources[office["source"]]
            offices.append(
                {
                    "mpInternalId": internal,
                    "wahlperiode": wahlperiode,
                    "kind": office["kind"],
                    "title": office["title"],
                    "ministry": office.get("ministry"),
                    "startDate": office["startDate"],
                    "endDate": office.get("endDate"),
                    "source": f"override:{overrides.get('asOf', 'unknown')}:{source['citation']}",
                }
            )
            report.from_override += 1

    offices.sort(key=lambda o: (o["startDate"], o["mpInternalId"], o["kind"]))
    return offices, report


def stammdaten_age_days(version: str | None, today: date) -> int | None:
    """How old the dump is, from its `<VERSION>` Unix timestamp."""
    if not version or not version.isdigit():
        return None
    created = date.fromtimestamp(int(version))
    return (today - created).days
