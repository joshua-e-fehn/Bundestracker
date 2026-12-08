"""Source models → Convex ingestion payloads.

Every function here is **pure**: models in, JSON-ready dicts out, no network and
no clock. That is what makes the traps this file encodes testable — the ones
that would otherwise only show up as a plausible wrong number in production.

Four conventions come from webapp/convex/schema.ts and are enforced at this
boundary rather than trusted downstream:

1. **Absent is `null`, never a missing key.** The Convex validators require
   every nullable field to be *present*, so a forgotten field is a 400 naming
   it rather than a row silently written without it.

   The one deliberate exception is the `mps` enrichment columns, and it is the
   exception that proves the rule: because every ingestion mutation is a
   `ctx.db.patch` over the keys present, a key sent as null does not describe
   an absence, it *causes* one. That is safe for a source read in full on every
   run and destructive for one a given run may not have reached — see the ⚠ in
   `mp_payload`, and the outage it documents.
2. **Dates are ISO `YYYY-MM-DD` strings**, so lexicographic order is
   chronological and an index range needs no parsing. The sources publish
   `TT.MM.JJJJ` and `datetime.date`; converting is this layer's job.
3. **MPs are referenced by the internal id**, minted in `join.py`. No payload
   here carries a Stammdaten or DIP id in an `mpInternalId` field.
4. **Fraktion is the short form.** Stammdaten spells the group out in full
   (`Fraktion der Christlich Demokratischen Union/Christlich - Sozialen
   Union`) where the vote sheets, DIP and the UI all say `CDU/CSU`; §6.4 warns
   the two vocabularies do not overlap at all, so an explicit mapping is
   required and a missing entry must be visible.

Three transforms carry a finding that is not obvious from the field names:

- **Speeches are segments, not `<rede>` elements** (§5.2). The parser already
  re-attributes on every `klasse="redner"` paragraph; this layer must not
  re-aggregate them back into one row per element.
- **Motion identity is the Vorgang, not the Drucksache** — see
  `dedupe_motions`, where a Kleine Anfrage and the government's answer would
  otherwise collapse into one row with the answer's title.
- **Authorship never comes from `autoren_anzeige`** (§3.4, capped at four). It
  comes from `/aktivitaet`, one record per MP per document.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Iterable, Iterator
from datetime import date
from typing import Any, NamedTuple

from bundestrack.models.dip import (
    NAMENTLICHE_ABSTIMMUNG,
    Aktivitaet,
    Beschlussfassung,
    Drucksache,
    Fundstelle,
    Vorgang,
    Vorgangsposition,
)
from bundestrack.models.enrichment import (
    MPContact,
    MPEnrichment,
    MPProfileLink,
    normalise_printed_name,
)
from bundestrack.models.speeches import Protocol
from bundestrack.models.stammdaten import MP, Mandate
from bundestrack.models.votes import Vote, VoteSheet
from bundestrack.pipeline.join import MPResolver

logger = logging.getLogger(__name__)

#: A Convex ingestion payload: JSON-ready, validated at the far end.
Payload = dict[str, Any]


class TransformError(ValueError):
    """A record cannot be transformed into a valid payload.

    Raised rather than returning a half-filled payload, because the Convex
    validators would reject it anyway — and a 400 from a batch of 500 fails all
    500. Failing here names the one record at fault.
    """


# --- Fraktion vocabulary --------------------------------------------------

#: Stammdaten's long forms → the short form everything else uses (§6.4).
#:
#: Matched on a normalised substring rather than by equality: the dump spells
#: the CDU/CSU group with spaces around its hyphen (`Christlich - Sozialen`)
#: and the exact wording has changed between periods, so an equality table
#: would break silently on a reprint — and a Fraktion that fails to map is a
#: value the seating order, the rankings filter and the UI all fail to match.
FRAKTION_PATTERNS: tuple[tuple[str, str], ...] = (
    ("christlich demokratischen union", "CDU/CSU"),
    ("cdu/csu", "CDU/CSU"),
    ("sozialdemokratischen partei", "SPD"),
    ("bündnis 90", "BÜNDNIS 90/DIE GRÜNEN"),
    ("grünen", "BÜNDNIS 90/DIE GRÜNEN"),
    ("alternative für deutschland", "AfD"),
    ("afd", "AfD"),
    ("freien demokratischen partei", "FDP"),
    ("fdp", "FDP"),
    ("die linke", "Die Linke"),
    ("linkspartei", "Die Linke"),
    ("pds", "Die Linke"),
)

#: What an MP with no group is called. Matches `FACTION_ORDER` in
#: webapp/convex/seating.ts, which places them at the edges of the arc.
FRAKTIONSLOS = "Fraktionslos"


def normalise_fraktion(value: str | None) -> str:
    """Any source's spelling of a parliamentary group → the short form.

    Returns `Fraktionslos` for an absent group, which is a real status rather
    than missing data: three WP21 MPs sit without one (§9).

    An unrecognised value is returned as published and logged. Mapping it to
    `Fraktionslos` would be worse — it would quietly move an MP out of their
    group — and dropping it would empty the field the roster is filtered by.
    """
    if not value or not value.strip():
        return FRAKTIONSLOS
    text = value.strip()
    folded = text.casefold()
    if "fraktionslos" in folded:
        return FRAKTIONSLOS
    for needle, short in FRAKTION_PATTERNS:
        if needle in folded:
            return short
    logger.warning(
        "Unmapped Fraktion %r — passing it through. Add it to FRAKTION_PATTERNS "
        "(docs/api-research.md §6.4).",
        text,
    )
    return text


# --- text -----------------------------------------------------------------


def clean_text(value: str | None) -> str | None:
    """Collapse whitespace in a source string, including the line breaks in it.

    DIP embeds literal `\\r\\n` inside titles — `"Haushaltsführung 2024\\r\\nÜber-
    und außerplanmäßige Ausgaben…"` — and the protocol XML uses non-breaking
    spaces (§4.2). Both survive into the database untouched, where they break a
    single-line UI and, worse, sit inside the `subject` that `questions` uses as
    part of its natural key: a re-export that changes one line break turns an
    upsert into an insert.

    `.split()` treats `\\r`, `\\n`, `\\t` and `\\xa0` alike, so one pass covers
    every spelling the sources use.
    """
    if value is None:
        return None
    return " ".join(value.split()) or None


def require_text(value: str | None, what: str) -> str:
    """As `clean_text`, for a field the schema requires."""
    cleaned = clean_text(value)
    if not cleaned:
        raise TransformError(f"{what} has no title, which the Convex schema requires")
    return cleaned


# --- dates ----------------------------------------------------------------


def iso(value: date | None) -> str | None:
    """A date as the schema stores it, or None."""
    return value.isoformat() if value else None


def require_iso(value: date | None, what: str) -> str:
    """As `iso`, for a field the schema requires."""
    if value is None:
        raise TransformError(f"{what} has no date, which the Convex schema requires")
    return value.isoformat()


# --- MPs ------------------------------------------------------------------


def contact_payload(contact: MPContact | None) -> Payload | None:
    """An MP's contact block → the nested object the schema stores.

    Null for an MP whose page published nothing, which is distinct from an MP
    whose page has not been fetched — both end up null here, and the enrich
    stage's notes are what tell the two apart.

    ⚠ No `email` and no `phone` key, because neither exists to fill: the
    Stammdaten DTD declares no contact elements, and 110 biography pages audited
    on 2026-07-31 carry no address and no number (models/enrichment.py).
    `formUrl` is the Bundestag's own substitute — a form a reader submits, not an
    address.

    The Berlin office is omitted for a different reason: it is the same
    building for all 630 MPs, so it belongs in the UI as a constant rather than
    in 630 database rows.
    """
    if contact is None or contact.is_empty:
        return None
    return {
        "formUrl": contact.form_url,
        "constituencyOffice": contact.constituency_office,
        "homepage": contact.homepage,
        "socials": [
            {"platform": profile.platform, "url": profile.url} for profile in contact.socials
        ],
    }


def federal_state(mandate: Mandate) -> str | None:
    """A mandate's `WKR_LAND`, as the source publishes it, or None.

    Deliberately thin, and every line of that is a decision:

    **Never inferred.** The only other things a mandate carries that correlate
    with a Land are the party (every group stands in every one), the
    constituency name (measured: **0** of 13 046 `WKR_NAME` values name a Land,
    which is why the regex this replaces returned null for every MP who has
    ever sat) and `LISTE`. So a missing `WKR_LAND` is a missing answer, and
    reporting it as one is the only honest option.

    **`LISTE` is not a fallback.** It is tempting — 21 of WP21's 635 mandates
    have an empty constituency block and every one of them names a Land in
    `LISTE`, so merging it would take the period from 96.7 % to 100 % coverage.
    It is still wrong. Where both fields are present they disagree on 2 of
    2 583 rows (WP19 `11004728`: `WKR_LAND` SH, `LISTE` BW; WP20 `11005316`:
    NI vs NW), which is a member standing on one Land's list for a seat counted
    in another — a real distinction, and the two fields answer different
    questions. `LISTE` also carries `*`, `**` and `***` for the Saarland
    accession, West Berlin and the Volkskammer election (§6.2), none of which
    is a Land at all. Filling a "which state is this member from" column from
    it would publish a claim the source does not make, in the ~0.08 % of cases
    where it matters most.

    **Not normalised.** The codes are period-scoped — `BWG`/`NDS`/`NRW` before
    WP18, `BW`/`NI`/`NW` from WP18 (§6.2) — and a mapping would need to be
    per-period and would rename entities (`WBB`, Württemberg-Baden) that no
    longer exist. Stored verbatim; the UI scopes every state filter to one
    period and builds its options from the data.

    `clean_text` is applied for the same reason every other string field gets
    it: the source emits `<TAG/>` for absent, `blank_to_none` in the XML layer
    already maps that to None, and this is the second belt for a value that
    arrived as whitespace.
    """
    return clean_text(mandate.wkr_land)


def mp_payload(
    mp: MP,
    mandate: Mandate,
    internal_id: str,
    *,
    dip_person_id: str | None = None,
    enrichment: MPEnrichment | None = None,
) -> Payload:
    """One `(MP, Wahlperiode)` mandate → the `mps` row.

    One row per *mandate*, not per human: `party`, `fraktion`, `constituency`,
    `federalState` and `datesInOffice` all change between periods, and six WP21
    MPs changed Fraktion mid-period (§6.4). `internalId` is what identifies the
    human across periods.

    `federalState` is sent as an explicit null when the source leaves it empty,
    *unlike* the enrichment columns below. The difference is which source it
    comes from: Stammdaten is re-read in full on every run, so this transform
    always knows the answer and "the source says nothing here" is a fact worth
    writing. The enrichment columns come from sources a run may not reach, so
    for them a null would mean "I did not look" — which the patch below would
    apply as an erasure.

    `enrichment` carries the portrait, occupation, education and contact block,
    resolved by the enrich stage and held on the resolver. It is threaded
    *through this payload* rather than written by a mutation of its own, and
    that is deliberate: this upsert replaces the row's columns, and it runs
    again on every sync and a second time within one (`link_dip_persons`
    re-posts the roster to patch in the DIP crosswalk). A separately-written
    `photoUrl` would therefore survive until the next roster write and no
    longer.

    ⚠ **An enrichment column this run did not resolve is omitted, not nulled.**
    The Convex upsert is a `ctx.db.patch` over exactly the keys present
    (`webapp/convex/lib/ingest.ts:123`), so a key sent as null *clears* the
    stored value while an absent key leaves it alone. Emitting null for "the
    enrich stage did not reach this MP" therefore does not describe the MP, it
    destroys what an earlier run had already learned about them — and stage 1
    builds its payload from an empty resolver on every single run, so the
    roster post that opens each sync would blank the whole chamber. That is
    exactly what happened in production on 2026-07-29: 633 portraits and 623
    contact blocks went to zero in one batch write at 11:13:56 UTC, leaving the
    site rendering initials for all 635 members.

    Omission is per column rather than all-or-nothing because the sources
    arrive at different rates: the portrait listing is cheap and re-read every
    sync, while the ~280 KB biography pages are gated on a 30-day TTL
    (`pipeline.state.CONTACT_TTL`). A sync that refreshed only the portraits
    must not blank the contact block it deliberately did not fetch. `None`
    means "this run has nothing to say about that column", and the way to say
    nothing to a patch is to leave the key out.

    Genuinely clearing a column is therefore not expressible here, and that is
    the right trade: these fields only ever gain values (a portrait is
    published, an office is listed), and a member who leaves is removed by
    their mandate row ending, not by their photograph being unset.
    """
    name = mp.current_name
    if name is None:
        raise TransformError(f"Stammdaten MP {mp.id} has no <NAME> entry")

    start = iso(mandate.start_date)
    portrait = enrichment.portrait if enrichment else None
    payload: Payload = {
        "internalId": internal_id,
        "stammdatenId": mp.id,
        # Includes the Ortszusatz, which is part of the name and disambiguates
        # identical ones — `Hubertus Heil (Peine)` (§7.1).
        "name": name.display_name,
        "vorname": name.vorname,
        "nachname": name.nachname,
        # Stored exactly as Stammdaten spells it, parentheses included: adding
        # a second pair is one of the two causes of the naive join's 21/630
        # failures (§7.1).
        "ortsZusatz": name.ortszusatz,
        # The vote sheets file this under a column headed `Titel`, which does
        # *not* hold academic titles (§4.1). `adel` is folded in because the
        # sheets print the two together (`Frhr. von Stetten`).
        "praefix": " ".join(p for p in (name.adel, name.praefix) if p) or None,
        "party": mp.partei_kurz or "",
        "fraktion": normalise_fraktion(mandate.fraktion()),
        "constituency": clean_text(mandate.wkr_name),
        # `WKR_LAND`, as published — never inferred. Null for the 21 WP21
        # mandates whose constituency block is empty entirely; those carry a
        # Land in `LISTE`, which is deliberately not merged in. See
        # `federal_state` for the measurements behind both decisions.
        "federalState": federal_state(mandate),
        "wahlperiode": mandate.wahlperiode,
        "bio": clean_text(mp.vita_kurz),
        "birthDate": iso(mp.geburtsdatum),
        "profession": clean_text(mp.beruf),
        "electionMethod": mandate.mandatsart,
        # An open `end` means still serving, and must stay distinguishable from
        # a date: that is how §6.2 reconciles 635 mandate rows to 630 seats.
        "datesInOffice": ({"start": start, "end": iso(mandate.end_date)} if start else None),
    }

    # Everything above comes from Stammdaten, which every run reads in full, so
    # those keys are always present and always authoritative. Everything below
    # comes from a source this run may not have reached — see the ⚠ above on
    # why an unresolved column is left out rather than sent as null.
    #
    # The DIP crosswalk is omitted for the same reason as the enrichment
    # columns: it is resolved by a *later* stage (`link_dip_persons`), so stage 1
    # and any roster post that skips that stage — `scripts/run-enrichment.py`,
    # `repair-vote-sources` — hold no id yet. Sent as null, that erased every
    # stored id in WP18–20 (ENG-334); absent, the stored one is kept.
    if dip_person_id is not None:
        payload["dipPersonId"] = dip_person_id
    # Hotlinked, never rehosted, and never shown without `photoCredit`: these
    # are photographer-credited works rather than open-licensed ones (§6.5), so
    # the two fields are written as a pair and omitted as a pair.
    if portrait:
        payload["photoUrl"] = portrait.url
        payload["photoCredit"] = portrait.credit
    # Stammdaten publishes no education field of its own — `BERUF` is the
    # occupation and is mapped to `profession` above. This comes from
    # abgeordnetenwatch instead, which covers 83.4 % of WP21.
    education = clean_text(enrichment.education) if enrichment else None
    if education is not None:
        payload["education"] = education
    # Deliberately *not* a duplicate of `profession`. Stammdaten's `BERUF` is
    # the trade an MP practised before the mandate; abgeordnetenwatch's
    # `occupation` is what they do now, which for a sitting member is often
    # `MdB`. The two disagree usefully and both are kept.
    occupation = clean_text(enrichment.occupation) if enrichment else None
    if occupation is not None:
        payload["occupation"] = occupation
    # Built first and tested afterwards, rather than gated on
    # `if enrichment.contact:`. An `MPContact` is a pydantic model with no
    # `__bool__`, so an *empty* one is truthy while `contact_payload` maps it to
    # None — a guard on the model would therefore have written `contact: None`
    # for exactly the MPs whose biography page was fetched and published
    # nothing, which `_load_contacts` counts separately for that reason (10 of
    # 635 in the WP19 backfill). That is the same erasing write this function
    # exists to avoid, so the test is on the payload the way it is two lines up.
    contact = contact_payload(enrichment.contact) if enrichment else None
    if contact is not None:
        payload["contact"] = contact
    return payload


def roster_payloads(resolver: MPResolver) -> list[Payload]:
    """The whole roster for the resolver's period.

    First in §11.1's dependency order, and enforced as such by Convex: every
    other ingestion mutation rejects a record naming an MP who is not here.
    """
    payloads: list[Payload] = []
    for mp in resolver.roster():
        mandate = mp.mandate_for(resolver.wahlperiode)
        if mandate is None:  # pragma: no cover - `roster()` filters on this
            continue
        internal = resolver.from_stammdaten_id(mp.id)
        if internal is None:  # pragma: no cover - same
            continue
        payloads.append(
            mp_payload(
                mp,
                mandate,
                internal,
                dip_person_id=resolver.dip_person_id_for(internal),
                # Null until the enrich stage has run, and re-read here on every
                # roster post so a later stage's re-post carries the enrichment
                # rather than blanking it.
                enrichment=resolver.enrichment_for(internal),
            )
        )
    return payloads


def dip_link_payloads(resolver: MPResolver) -> list[Payload]:
    """`mps/link-dip` arguments for every MP whose DIP id resolved (§7.2).

    A separate stage from the roster upsert because it happens from a different
    source and a stage later — §11.1 puts the roster first precisely so it need
    not wait for DIP `/person`.
    """
    payloads: list[Payload] = []
    for internal in sorted(resolver.internal_ids()):
        dip_person_id = resolver.dip_person_id_for(internal)
        if dip_person_id is None:
            continue
        payloads.append(
            {
                "internalId": internal,
                "wahlperiode": resolver.wahlperiode,
                "dipPersonId": dip_person_id,
            }
        )
    return payloads


# --- enrichment -----------------------------------------------------------


def portrait_enrichment(
    profiles: Iterable[MPProfileLink], resolver: MPResolver
) -> tuple[list[MPEnrichment], list[str]]:
    """Listing entries → enrichment, joined to the roster by printed name.

    Returns the matches and the printed names that did not match, because both
    are worth reporting: the listing is the complete roster from the
    Bundestag's own side, so a name here that resolves to nobody means the
    Stammdaten snapshot is behind (§7.3), not that the MP is fictitious.

    Measured live on 2026-07-27: 635 of 639 resolved, none ambiguously. Two of
    the four misses were middle initials (`Hoffmann, Philip M. A.`;
    `Giersch, Alexis L.`), which `MPName.forename_variants` now indexes; the
    rest are MPs missing from the dump entirely, which only a fresher dump
    fixes.

    ⚠ **A miss is quarantined, not merely returned.** These are entries in the
    Bundestag's own listing of the sitting chamber, so one that resolves to
    nobody names a real member the Stammdaten snapshot is behind on (§7.3) —
    and until this routed them to `resolve_listed_name`, the stage's own note
    said the quarantine retried them while nothing ever put them there. The
    return value is unchanged and still drives that note; the quarantine is
    what makes the retry real.

    An MP whose portrait had no photographer credit arrives here with
    `portrait=None` (the parser drops it, §6.5) and still yields an entry: the
    profile URL is what a later contact fetch needs, and it is independent of
    whether the picture was usable.
    """
    matched: list[MPEnrichment] = []
    unmatched: list[str] = []
    for profile in profiles:
        name = normalise_printed_name(profile.printed_name)
        if name is None:
            # No comma at all — the listing's non-MP teaser (a section header,
            # a promotional card). There is no name here to quarantine, so this
            # is reported as unmatched without claiming a member is missing.
            unmatched.append(profile.printed_name)
            continue
        internal = resolver.resolve_listed_name(
            name.nachname, name.vorname, name.particle, context=profile.profile_url
        )
        if internal is None:
            unmatched.append(profile.printed_name)
            continue
        matched.append(MPEnrichment(internal_id=internal, portrait=profile.portrait))
    return matched, unmatched


def politician_enrichment(
    politicians: dict[str, dict[str, str | None]], resolver: MPResolver
) -> list[MPEnrichment]:
    """abgeordnetenwatch records → enrichment, joined by **Stammdaten id**.

    The only external join in the pipeline that needs no names at all:
    `ext_id_bundestagsverwaltung` is the 8-digit Stammdaten id verbatim
    (`api.abgeordnetenwatch.iter_politicians`), so §7.1's failure modes do not
    apply. The dict is keyed by that id.

    Politicians outside this period's roster are skipped — the source covers
    people across every Bundestag since 2005, and only this period's are being
    enriched.

    ⚠ Scoped against `internal_ids()` rather than on `from_stammdaten_id`
    alone. That lookup indexes the *whole* Stammdaten dump — 4 614 MPs across
    every period, against 635 seats in WP21 — because its own caller
    (`speech_payloads`, §5.2) needs to resolve a `<redner id>` from a sitting
    that may predate the period being loaded. So it answers with an internal id
    for someone who is not on this roster, and without this check the stage
    reported enriching **1 790 of 635** MPs: every former member the source
    happens to carry, attached to a mandate row that does not exist. Convex
    would have rejected those rows, but the count was wrong long before the
    write.
    """
    roster = resolver.internal_ids()
    enriched: list[MPEnrichment] = []
    for stammdaten_id, fields in politicians.items():
        internal = resolver.from_stammdaten_id(stammdaten_id)
        if internal is None or internal not in roster:
            continue
        if not (fields.get("occupation") or fields.get("education")):
            continue
        enriched.append(
            MPEnrichment(
                internal_id=internal,
                occupation=fields.get("occupation"),
                education=fields.get("education"),
            )
        )
    return enriched


def contact_enrichment(internal_id: str, contact: MPContact) -> MPEnrichment:
    """One MP's fetched contact block, as an enrichment record to merge."""
    return MPEnrichment(internal_id=internal_id, contact=contact)


# --- committees -----------------------------------------------------------


def committee_payloads(resolver: MPResolver) -> list[Payload]:
    """Committee seats for the whole roster.

    ⚠ Current Wahlperiode only, permanently: MdB-Stammdaten is the only
    machine-readable committee source in existence and all 1 744 `Ausschuss`
    entries belong to WP21 (§6.3, §6.4). For an earlier period this returns
    nothing because nothing was published — not because nobody sat on a
    committee, which is a distinction the UI has to make.

    `Mandate.committees()` deduplicates, so a chair listed twice — once as
    `Vorsitzender`, once as `Ordentliches Mitglied` (§6.3) — is one seat.
    """
    payloads: list[Payload] = []
    for mp in resolver.roster():
        mandate = mp.mandate_for(resolver.wahlperiode)
        internal = resolver.from_stammdaten_id(mp.id)
        if mandate is None or internal is None:  # pragma: no cover
            continue
        for membership in mandate.committees():
            payloads.append(
                {
                    "mpInternalId": internal,
                    "committeeName": require_text(
                        membership.name, f"Committee seat for {internal}"
                    ),
                    "role": membership.role,
                    "wahlperiode": mandate.wahlperiode,
                    # Day-level, which is finer than anything DIP offers (§6.3).
                    "startDate": iso(membership.start_date),
                    "endDate": iso(membership.end_date),
                }
            )
    return payloads


# --- committee referrals --------------------------------------------------


def committee_referral_payloads(
    positions: Iterable[Vorgangsposition], *, wahlperiode: int
) -> Iterator[Payload]:
    """Procedure steps → the committees each one referred a bill to (§3.3).

    ⚠ **Not committee membership, and not per-MP work.** A referral names a
    committee and a document; there is no person on the record. This is
    deliberately a different table from `committee_payloads` above, and the two
    must never be merged — see the header of webapp/convex/committeeReferrals.ts
    for the specific misreading that would invite.

    One payload per `(step, committee)`: a step refers a bill to three or four
    committees at once, exactly one of them leading.

    ⚠ `wahlperiode` is a **parameter, not a field on the record**. DIP publishes
    no `wahlperiode` on `/vorgangsposition` — verified against the live API and
    against this repo's own fixtures, where every position carries `None`. So it
    comes from the query that selected these rows (`f.wahlperiode=N`), which is
    the only thing that actually knows. Reading it off the model would have
    written `null` into a required column on every row.

    Every nullable value is passed through as the source gave it. `federfuehrung`
    in particular is **not** defaulted to `False` — "not stated" and "not the
    lead" are different claims, and only the source may make either. Nor is
    `ueberweisungsart` dropped for being empty everywhere it was measured; a
    value appearing later should land in the column rather than vanish.
    """
    for position in positions:
        if not position.ueberweisung:
            continue
        for referral in position.ueberweisung:
            committee = clean_text(referral.ausschuss)
            if not committee:
                # A referral with no committee names nothing. Skipped rather
                # than written with an empty key, which would collide with
                # every other such row on the same step.
                logger.warning(
                    "Vorgangsposition %s carries a referral with no committee — skipping",
                    position.id,
                )
                continue
            yield {
                "dipVorgangspositionId": position.id,
                "dipVorgangId": position.vorgang_id,
                "committeeName": committee,
                "committeeAbbreviation": clean_text(referral.ausschuss_kuerzel),
                "leadCommittee": referral.federfuehrung,
                "referralType": clean_text(referral.ueberweisungsart),
                "positionKind": clean_text(position.vorgangsposition),
                # The paper referred, from the step's own Fundstelle. Not from
                # `beschlussfassung[].dokumentnummer`, which is a *different*
                # document number and mis-joins — see the note in
                # `bundestag-vote-outcomes`.
                "documentNumber": clean_text(
                    position.fundstelle.dokumentnummer if position.fundstelle else None
                ),
                "title": require_text(position.titel, f"Referral on step {position.id}"),
                "date": require_iso(position.datum, f"Referral on step {position.id}"),
                "wahlperiode": wahlperiode,
            }


# --- the ballot → Vorgang join --------------------------------------------

#: A named ballot's key in the index below: `(sitting, yes, no, abstain)` —
#: four ints, all from the ballot's own record.
#:
#: The Wahlperiode is *not* part of the key, because the map itself is scoped
#: per run (`Pipeline._ballot_vorgaenge`) and a run is one period. Adding it
#: here would be redundant on every insert and would let the same sheet's
#: key change meaning if the map ever escaped that scope — which is exactly
#: the kind of drift the `_ambiguous_ballot_keys` invariant (M1) has to hold
#: against.
BallotKey = tuple[int, int, int, int]


def _sitting_number(position: Vorgangsposition) -> int | None:
    """The sitting a plenary step belongs to, from `fundstelle.dokumentnummer`.

    ⚠ **Only when the Fundstelle is a Plenarprotokoll.** The sibling
    `beschlussfassung[].dokumentnummer` is a *Drucksache* number, so an
    unguarded parse of `"21/216"` yields "sitting 216" — a plausible wrong join
    rather than an error, which is the worst shape a bug can take here.
    """
    fundstelle = position.fundstelle
    if fundstelle is None or fundstelle.dokumentart != "Plenarprotokoll":
        return None
    _, _, sitting = (fundstelle.dokumentnummer or "").partition("/")
    return int(sitting) if sitting.isdigit() else None


#: The counts inside `abstimm_ergebnis_bemerkung` — see `_tally`.
_TALLY = re.compile(r"(\d+)\s*:\s*(\d+)\s*:\s*(\d+)")


def _tally(bemerkung: str | None) -> tuple[int, int, int] | None:
    """`yes:no:abstain` out of `abstimm_ergebnis_bemerkung`.

    Free text with the counts *somewhere inside it*, in at least four observed
    shapes: `"519:43:0"`, `"539:56:1 (Annahme der Beschlussempfehlung…)"`,
    `"übrige Teile; 297:130:134"`, and prose carrying no counts at all. So this
    searches rather than anchors, and never splits on `:` — a `.split(":")` on
    the third shape raises, and on the second silently keeps a suffix.
    """
    if not bemerkung:
        return None
    match = _TALLY.search(bemerkung)
    if match is None:
        return None
    return (int(match.group(1)), int(match.group(2)), int(match.group(3)))


def _named_votes(
    positions: Iterable[Vorgangsposition],
) -> Iterator[tuple[BallotKey, str, Beschlussfassung]]:
    """Every named-vote decision that carries a usable `(sitting, tally)` key.

    The one walk both indexes below are built from, so the Vorgang link and the
    outcome cannot disagree about which DIP decision a ballot key names.
    """
    for position in positions:
        sitting = _sitting_number(position)
        if sitting is None:
            continue
        for beschluss in position.beschlussfassung:
            if beschluss.abstimmungsart != NAMENTLICHE_ABSTIMMUNG:
                continue
            counts = _tally(beschluss.abstimm_ergebnis_bemerkung)
            if counts is None:
                # Prose with no numbers in it. §4.1's sheet is still ingested;
                # it simply carries no procedure, which the schema calls null.
                continue
            yield (sitting, *counts), position.vorgang_id, beschluss


def ballot_vorgang_index(positions: Iterable[Vorgangsposition]) -> dict[BallotKey, str]:
    """Named-vote steps → `{(wp, sitting, yes, no, abstain): vorgang_id}`.

    ## Why a tally is part of the key

    The XLSX vote sheet and DIP share **no identifier at all**. The sheet's
    identity is `(wahlperiode, sitzungnr, abstimmnr)`; DIP knows the sitting but
    numbers its ballots differently or not at all. What both publish is the
    result, so the join is the sitting plus the counts — verified exact and
    unique on all 8 ballots of WP21 sitting 90, and resolving 65 of 69 WP21
    ballots overall.

    The four that do not resolve are genuine divergences, where DIP files the
    vote under a different sitting or a different tally. They stay unjoined:
    a ballot with the *wrong* procedure attached would link a member's §31
    declaration to a vote they did not cast it on, and nothing downstream could
    detect that.

    A key that two different procedures claim is dropped for the same reason —
    an ambiguous join is not a join.
    """
    index: dict[BallotKey, str] = {}
    ambiguous: set[BallotKey] = set()

    for key, vorgang_id, _ in _named_votes(positions):
        existing = index.get(key)
        if existing is not None and existing != vorgang_id:
            ambiguous.add(key)
            logger.warning(
                "Ballot key %s claimed by procedures %s and %s — dropping the join",
                key,
                existing,
                vorgang_id,
            )
            continue
        index[key] = vorgang_id

    for key in ambiguous:
        index.pop(key, None)
    return index


class BallotOutcome(NamedTuple):
    """What the chamber decided on one named ballot, as DIP published it.

    `result` is `beschlusstenor` verbatim (whitespace collapsed, nothing else):
    the /votes filter groups on the stored string and the frontend translates
    only exact, known tenors (webapp/lib/vote-outcomes.ts), so a "tidied" or
    mapped value here would break both. `note` is the free text left in
    `abstimm_ergebnis_bemerkung` once the tally is taken out — e.g.
    `Annahme der Beschlussempfehlung auf Ablehnung` beside a tenor of
    `Ablehnung der Vorlage`, which is the qualifier that explains it.
    """

    result: str
    note: str | None


def _outcome_note(bemerkung: str | None) -> str | None:
    """`abstimm_ergebnis_bemerkung` with the tally removed, or None if that
    leaves nothing. One enclosing pair of parentheses is unwrapped — the shape
    is `"539:56:1 (Annahme der Beschlussempfehlung…)"` — but a parenthesis
    inside the prose is kept, so `"foo (bar)"` does not lose its `)`."""
    if not bemerkung:
        return None
    remainder = (clean_text(_TALLY.sub(" ", bemerkung, count=1)) or "").strip(" ;,:")
    if remainder.startswith("(") and remainder.endswith(")") and remainder.count("(") == 1:
        remainder = remainder[1:-1].strip()
    return remainder or None


def ballot_outcome_index(positions: Iterable[Vorgangsposition]) -> dict[BallotKey, BallotOutcome]:
    """Named-vote steps → `{(sitting, yes, no, abstain): BallotOutcome}`.

    Built over the same keys as `ballot_vorgang_index` and with the same rule:
    a key two *different* claims land on is dropped, never resolved by order.
    A claim here is `(procedure, outcome)`, so the key is dropped if two
    procedures name it (even with identical tenors — the link is ambiguous,
    and an outcome is only ever attached through an unambiguous link) or if one
    procedure publishes two different outcomes for the same tally.

    ⚠ **Nothing here infers an outcome.** No `yes > no` fallback: named ballots
    include special-majority decisions (Kanzlermehrheit, two-thirds for the
    Basic Law), where a plurality of yes votes is a *rejection*. A ballot DIP
    does not publish an unambiguous tenor for has no entry, and stays empty.
    """
    claims: dict[BallotKey, tuple[str, BallotOutcome]] = {}
    ambiguous: set[BallotKey] = set()

    for key, vorgang_id, beschluss in _named_votes(positions):
        result = clean_text(beschluss.beschlusstenor)
        if not result:
            continue
        claim = (
            vorgang_id,
            BallotOutcome(result, _outcome_note(beschluss.abstimm_ergebnis_bemerkung)),
        )
        existing = claims.get(key)
        if existing is not None and existing != claim:
            ambiguous.add(key)
            continue
        claims[key] = claim

    return {key: outcome for key, (_, outcome) in claims.items() if key not in ambiguous}


def ballot_key(sheet: VoteSheet) -> BallotKey:
    """The same key, computed from a parsed XLSX sheet.

    The counts come from the sheet's own rows, which is the only place they
    exist — the XLSX publishes no totals line. So both sides of the join are
    derived from what each source actually published, and neither is taken on
    trust from the other.
    """
    counts = sheet.tally()
    return (sheet.sitzungnr, counts[Vote.YES], counts[Vote.NO], counts[Vote.ABSTAIN])


# --- vote explanations (§ 31 GO-BT) ---------------------------------------


def vote_explanation_payloads(
    aktivitaeten: Iterable[Aktivitaet], resolver: MPResolver
) -> Iterator[Payload]:
    """`Erklärung nach § 31 GO-BT` → the member's declared reason for a vote.

    The one authoritative explanation attached to a named ballot. A ballot's
    *title* says what was decided; this says why one named member decided it
    that way, in that member's own words — which is why the words themselves are
    **never** synthesised here.

    What is stored is what DIP publishes: that the declaration exists, whose it
    is, which procedure it concerns, and the page-anchored PDF link to where it
    is printed. `subject` carries the referenced procedure's title — *what* was
    voted on, not *why* — and is named so that no caller mistakes one for the
    other.

    An unresolved `person_id` is skipped rather than quarantined, for the same
    reason `activity_payloads` skips one: it means the DIP↔Stammdaten crosswalk
    has not linked that person yet, which resolves itself on a later sync.
    """
    for aktivitaet in aktivitaeten:
        if not aktivitaet.is_vote_explanation:
            continue
        internal = resolver.from_dip_person_id(aktivitaet.person_id)
        if internal is None:
            continue
        bezug = aktivitaet.vorgangsbezug[0] if aktivitaet.vorgangsbezug else None
        fundstelle = aktivitaet.fundstelle
        yield {
            "dipAktivitaetId": aktivitaet.id,
            "mpInternalId": internal,
            # The join to the ballot. `vorgangsbezug` is capped at four entries
            # (§3.4), but a declaration referenced exactly one procedure in
            # every record sampled — and it is the procedure the declaration was
            # filed *under*, so the first is the right one rather than merely
            # the available one.
            "dipVorgangId": bezug.id if bezug else None,
            "subject": clean_text(bezug.titel) if bezug else None,
            # Stored verbatim rather than assumed, because the string has
            # already drifted once: this repo recorded `§ 31 GO BT`, and the API
            # returns `Schriftliche Erklärung gem. § 31 Geschäftsordnung BT`.
            "aktivitaetsart": require_text(
                aktivitaet.aktivitaetsart, f"Vote explanation {aktivitaet.id}"
            ),
            "sourceUrl": clean_text(fundstelle.pdf_url if fundstelle else None),
            "protocolNumber": clean_text(fundstelle.dokumentnummer if fundstelle else None),
            "date": require_iso(aktivitaet.datum, f"Vote explanation {aktivitaet.id}"),
            "wahlperiode": aktivitaet.wahlperiode,
        }


# --- votes ----------------------------------------------------------------


def vote_sheet_payload(
    sheet: VoteSheet,
    *,
    outcome: BallotOutcome | None = None,
    title: str | None = None,
    sheet_date: date | None = None,
    dip_vorgang_id: str | None = None,
) -> Payload:
    """One ballot → the `voteSheets` row.

    The tallies are counted from the sheet's own rows, which is the only place
    they exist: the XLSX publishes no totals line. Convex stores them beside
    the per-MP records without deriving one from the other, so a partial record
    ingest reads as a disagreement rather than as a different result.

    `outcome` is DIP's `beschlusstenor` (and the remark beside it) when the
    referral stage resolved this ballot's key — the sheet itself does not carry
    the outcome, only the votes.

    ⚠ **`result` is omitted when there is no outcome, never sent as `""`.**
    The same reasoning as `dipVorgangId` below: an incremental sync whose
    referral window no longer covers a ballot knows nothing about its outcome,
    and sending `""` would blank a result an earlier run resolved. Convex
    defaults a *new* row to `""` and keeps an existing row's value
    (`resolveSheetResult` in webapp/convex/votes.ts), so the guarantee holds at
    both ends.

    ⚠ **`dip_vorgang_id` is omitted from the payload when the caller has no
    value for it, rather than sent as `null`.** The schema keeps this column
    `v.optional`, and `upsertRow` uses `db.patch`, which only touches fields
    present on the incoming object — so omitting preserves whatever the row
    already stored. Sending `null` on every backfill would erase every
    previously-resolved link the moment the referrals stage returned nothing
    (a WAF challenge, a period the source does not cover, a fresh run before
    the walk completes), and every §31 declaration on those ballots would go
    silently unreachable. See M2 in `/tmp/review-source-backed-ingestion-gaps.md`.
    The distinction between "resolved and empty" and "resolved to a procedure"
    is preserved through the map itself: the referral stage puts a resolved
    ballot into `_ballot_vorgaenge`; missing means unknown, not confirmed-null.
    """
    counts = sheet.tally()
    payload: Payload = {
        "wahlperiode": sheet.wahlperiode,
        "sitzungnr": sheet.sitzungnr,
        "abstimmnr": sheet.abstimmnr,
        # The title comes from the AJAX listing's link text, not from the
        # sheet: the XLSX carries the ballot's numbers and nothing naming it.
        "title": require_text(title or sheet.title, f"Ballot {sheet.key}"),
        "date": require_iso(sheet_date or sheet.date, f"Ballot {sheet.key}"),
        "yesCount": counts[Vote.YES],
        "noCount": counts[Vote.NO],
        "abstainCount": counts[Vote.ABSTAIN],
        "invalidCount": counts[Vote.INVALID],
        # Recoverable only from the XLSX: the protocol XML lists just the MPs
        # who cast a vote (§4.2), so a ballot ingested from XML alone would
        # report every absence as if it never happened.
        "absentCount": counts[Vote.ABSENT],
        "totalEligible": sheet.total_eligible,
        "sourceUrl": sheet.source_url,
    }
    if dip_vorgang_id is not None:
        payload["dipVorgangId"] = dip_vorgang_id
    if outcome is not None:
        # Sent as a pair, `null` note included: a corrected tenor must not keep
        # the previous tenor's remark.
        payload["result"] = outcome.result
        payload["resultNote"] = outcome.note
    return payload


def vote_record_payloads(sheet: VoteSheet, resolver: MPResolver) -> Payload:
    """One ballot's per-MP records, as `vote-records` expects them.

    Keyed by the ballot's natural key rather than a Convex id, so the pipeline
    posts a parsed sheet in one request without a round-trip.

    Rows whose name does not resolve are **quarantined by the resolver**, not
    dropped: §7.3 records two MPs in a July 2026 sheet missing from the
    Stammdaten dump entirely, and a silently skipped row is a vote that never
    happened. They are retried on a later sync.
    """
    records: list[Payload] = []
    for record in sheet.records:
        internal = resolver.resolve_vote_record(record)
        if internal is None:
            continue
        records.append(
            {
                "mpInternalId": internal,
                "vote": record.vote.value,
                # As printed on the ballot, which is not always the MP's
                # current group — six WP21 MPs changed mid-period (§6.4). Kept
                # so a historical ballot renders as it was.
                "partyAtVote": normalise_fraktion(record.fraktion) if record.fraktion else None,
                "remark": record.bemerkung,
            }
        )
    return {
        "wahlperiode": sheet.wahlperiode,
        "sitzungnr": sheet.sitzungnr,
        "abstimmnr": sheet.abstimmnr,
        "records": records,
    }


# --- speeches -------------------------------------------------------------


def speech_payloads(
    protocol: Protocol,
    resolver: MPResolver,
    *,
    protocol_id: str | None = None,
    include_zu_protokoll: bool = True,
) -> list[Payload]:
    """One sitting's speech segments.

    **One row per segment, not per `<rede>`.** §5.2 calls this the biggest trap
    in the corpus: one `<rede>` can hold several distinct speakers because a
    Zwischenfrage nests inside the speech it interrupts, and protocol 21/90 has
    112 `<rede>` against 197 speaker paragraphs. `api.protocols` has already
    re-attributed them; re-grouping here would put the fix back.

    `include_zu_protokoll` is explicit because §11.3 asks for it to be:
    *zu Protokoll gegebene Reden* were submitted for the record and never
    delivered aloud — 17 of 112 in 21/90, 0 of 191 in 20/177 — and whether they
    count should be a decision rather than an accident. They are included by
    default: the words were written and published under the MP's name.

    A speaker whose `<redner id>` is not on the roster is quarantined, not
    dropped (§7.3).
    """
    payloads: list[Payload] = []
    for speech in protocol.speeches:
        if speech.zu_protokoll and not include_zu_protokoll:
            continue
        internal = resolver.resolve_speaker_id(
            speech.speaker.id,
            context=f"WP{protocol.wahlperiode} sitting {protocol.sitzungnr}",
        )
        if internal is None:
            continue
        payloads.append(
            {
                "mpInternalId": internal,
                "protocolId": protocol_id,
                "protocolDate": require_iso(
                    speech.protocol_date or protocol.date,
                    f"Protocol {protocol.wahlperiode}/{protocol.sitzungnr}",
                ),
                "wahlperiode": speech.wahlperiode or protocol.wahlperiode,
                "sitzungnr": speech.sitzungnr or protocol.sitzungnr,
                # Part of the natural key, which is what lets an MP who speaks
                # four times have four rows instead of one overwritten thrice.
                "speechIndex": speech.speech_index,
                # Words, not segments: ranking by count puts a minister 36
                # speeches above a chancellor for saying 25 % less (§5.2).
                "wordCount": speech.word_count,
                "topic": clean_text(speech.topic),
                # Both optional in Convex (rows written before ENG-362/364 lack
                # them) and always sent from here, so a re-ingested sitting
                # carries them on every row. Stored rather than filtered: the
                # score decides what counts, and these let it.
                "zuProtokoll": speech.zu_protokoll,
                "segmentKind": str(speech.kind),
            }
        )
    return payloads


# --- activities -----------------------------------------------------------


#: The two chambers an activity can come from — the `f.zuordnung` it was
#: fetched with. Mirrors the `chamber` union on `activities` in
#: webapp/convex/schema.ts.
CHAMBER_BT = "BT"
CHAMBER_BR = "BR"

#: The feed's `referenceType` for a Bundesrat activity. Its own value rather
#: than `dipAktivitaet` so the feed can label it and must not score it — mirrors
#: `BUNDESRAT_REFERENCE` in webapp/lib/taxonomy.ts.
BUNDESRAT_REFERENCE = "dipAktivitaetBR"

#: Prefixed to a Bundesrat event's title (`Bundesrat: Rede`), so the chamber is
#: named wherever the title is shown.
BUNDESRAT_TITLE_PREFIX = "Bundesrat: "


def document_number(aktivitaet: Aktivitaet) -> str | None:
    """The Drucksache an activity was published under, for co-signer counting.

    `fundstelle.dokumentnummer` — `21/1234` — when the activity sits in a
    Drucksache, and None otherwise. A Plenarprotokoll number is deliberately
    dropped: every speaker in sitting 21/90 shares `21/90`, and treating that
    as one co-signed document would hand each speech a 1/N share of the whole
    sitting (ENG-368).
    """
    fundstelle = aktivitaet.fundstelle
    if fundstelle is None or fundstelle.dokumentart != "Drucksache":
        return None
    return clean_text(fundstelle.dokumentnummer)


def activity_payload(
    aktivitaet: Aktivitaet, internal_id: str, *, chamber: str = CHAMBER_BT
) -> Payload:
    """One `/aktivitaet` record → the `activities` row.

    The cheapest join in the corpus and the most important to keep complete:
    one record per MP per action, carrying `person_id` directly, so it needs no
    name matching (§3.5).

    ⚠ `aktivitaetsart` is passed through as an **open string**. The spec
    declares no enum and publishes no value list, and the values seen in
    research are a sample of 80 537 records — so anything that closed the set
    here would delete a whole class of parliamentary work from every MP's score
    with no error (§3.5). Convex buckets unknown kinds into a counted `other`.

    `titel` is the **person's name**, not a description of the action, so the
    description comes from the referenced Vorgang.

    `chamber` is always sent, `BT` included: a row re-read by the full
    activity re-sync then states its chamber rather than relying on the
    "absent means BT" default. `signerCount` is never sent — Convex derives it
    across batches (`refreshSignerCounts` in webapp/convex/activities.ts).
    """
    return {
        "dipAktivitaetId": aktivitaet.id,
        "mpInternalId": internal_id,
        "aktivitaetsart": aktivitaet.aktivitaetsart,
        "vorgangId": _first_vorgang_id(aktivitaet),
        "date": aktivitaet.datum.isoformat(),
        "wahlperiode": aktivitaet.wahlperiode,
        "description": _activity_description(aktivitaet),
        "chamber": chamber,
        "documentNumber": document_number(aktivitaet),
    }


def activity_payloads(
    aktivitaeten: Iterable[Aktivitaet], resolver: MPResolver, *, chamber: str = CHAMBER_BT
) -> Iterator[Payload]:
    """Every activity whose MP resolves, in order.

    An unresolved `person_id` is skipped rather than quarantined: it means the
    DIP↔Stammdaten crosswalk has not linked that person, which
    `MPResolver.unlinked_internal_ids` already tracks from the other side, and
    which resolves itself when `/person` is re-matched on the next sync.
    """
    for aktivitaet in aktivitaeten:
        internal = resolver.from_dip_person_id(aktivitaet.person_id)
        if internal is None:
            continue
        yield activity_payload(aktivitaet, internal, chamber=chamber)


def _first_vorgang_id(aktivitaet: Aktivitaet) -> str | None:
    """The procedure this activity belongs to.

    ⚠ `vorgangsbezug` is capped at four entries with the true count in
    `vorgangsbezug_anzahl` (§3.4). One is enough here — the activity is *about*
    a document, and the first reference is the one it was published under — but
    the cap is why nothing counts from the length of this list.
    """
    return aktivitaet.vorgangsbezug[0].id if aktivitaet.vorgangsbezug else None


def _activity_description(aktivitaet: Aktivitaet) -> str | None:
    """What the activity was about, from the referenced procedure.

    Not `aktivitaet.titel`: that field holds the *person's* name
    (`Luise Amtsberg, MdB, BÜNDNIS 90/DIE GRÜNEN`), which as a description
    would render every activity in the feed as the MP's own name (§3.5).
    """
    if aktivitaet.vorgangsbezug:
        return clean_text(aktivitaet.vorgangsbezug[0].titel)
    return clean_text(aktivitaet.abstract)


# --- questions ------------------------------------------------------------

#: `aktivitaetsart` values that are a parliamentary question, mapped to the
#: schema's closed union. Only these two: the Große/Kleine distinction is
#: constitutional — who must answer, and how — and there is no third kind
#: (webapp/convex/schema.ts). Schriftliche and Mündliche Fragen are real
#: instruments but not *Anfragen*, so they stay in `activities`, where the
#: score still counts them, rather than being forced into a union that has no
#: value for them.
QUESTION_KINDS = {
    "große anfrage": "major",
    "grosse anfrage": "major",
    "kleine anfrage": "minor",
}


def question_payload(aktivitaet: Aktivitaet, internal_id: str) -> Payload | None:
    """A question activity → the `questions` row, or None if it is not one.

    The natural key downstream is behavioural — `(MP, period, date)` narrowed
    by subject — because no external id identifies a question *as* a question:
    it arrives as a Drucksache and as an `/aktivitaet` record, and neither is
    the other's id.
    """
    kind = QUESTION_KINDS.get(aktivitaet.aktivitaetsart.strip().casefold())
    if kind is None:
        return None
    subject = _activity_description(aktivitaet)
    if not subject:
        return None
    return {
        "mpInternalId": internal_id,
        "subject": subject,
        "date": aktivitaet.datum.isoformat(),
        "wahlperiode": aktivitaet.wahlperiode,
        "type": kind,
    }


def question_payloads(
    aktivitaeten: Iterable[Aktivitaet], resolver: MPResolver
) -> Iterator[Payload]:
    for aktivitaet in aktivitaeten:
        internal = resolver.from_dip_person_id(aktivitaet.person_id)
        if internal is None:
            continue
        payload = question_payload(aktivitaet, internal)
        if payload is not None:
            yield payload


# --- motions --------------------------------------------------------------


def motion_from_vorgang(vorgang: Vorgang) -> Payload:
    """A procedure → the `motions` row.

    The procedure is the stabler of the two identities — one Vorgang spans
    several papers — which is why `findMotion` in webapp/convex/motions.ts
    tries `dipVorgangId` first.
    """
    return {
        "dipVorgangId": vorgang.id,
        "dipDrucksacheId": None,
        "drucksacheNr": None,
        "title": require_text(vorgang.titel, f"Vorgang {vorgang.id}"),
        "type": None,
        "date": require_iso(vorgang.datum, f"Vorgang {vorgang.id}"),
        "wahlperiode": vorgang.wahlperiode,
        "vorgangstyp": clean_text(vorgang.vorgangstyp),
    }


def motion_from_drucksache(drucksache: Drucksache) -> Payload:
    """A printed paper → the `motions` row, linked to its procedure.

    `drucksacheNr` is Bundestag-issued only. §5.1 warns that Bundesrat
    numbering is a bare running number that any `split("/")` misparses, which
    is why every DIP query passes `f.zuordnung=BT`.
    """
    reference = drucksache.vorgangsbezug[0] if drucksache.vorgangsbezug else None
    return {
        "dipVorgangId": reference.id if reference else None,
        "dipDrucksacheId": drucksache.id,
        "drucksacheNr": drucksache.dokumentnummer,
        "title": require_text(drucksache.titel, f"Drucksache {drucksache.id}"),
        "type": clean_text(drucksache.drucksachetyp),
        "date": drucksache.datum.isoformat(),
        "wahlperiode": drucksache.wahlperiode or 0,
        "vorgangstyp": clean_text(reference.vorgangstyp) if reference else None,
    }


def dedupe_motions(payloads: Iterable[Payload]) -> list[Payload]:
    """Collapse papers that share a procedure, keeping the earliest.

    Necessary because motion identity in Convex is the Vorgang: `findMotion`
    matches `dipVorgangId` before `dipDrucksacheId`, so posting a Kleine
    Anfrage and the government's answer — which share Vorgang `337602` — would
    patch one row twice and leave it titled with the answer.

    Earliest wins because the originating paper is the motion: the question is
    what an MP tabled, the answer is what the government sent back, and the
    sponsors attached to the row are the question's signatories.

    Papers with no Vorgang keep their own identity, since nothing can merge
    them and their Drucksache id is all they have.
    """
    by_vorgang: dict[str, Payload] = {}
    standalone: list[Payload] = []
    for payload in payloads:
        vorgang_id = payload.get("dipVorgangId")
        if not vorgang_id:
            standalone.append(payload)
            continue
        existing = by_vorgang.get(vorgang_id)
        if existing is None or payload["date"] < existing["date"]:
            # Merged rather than replaced: whichever paper is dropped may be
            # the only one carrying a Drucksache number or a type.
            by_vorgang[vorgang_id] = (
                payload if existing is None else _merge_motion(payload, existing)
            )
        else:
            by_vorgang[vorgang_id] = _merge_motion(existing, payload)
    return [*by_vorgang.values(), *standalone]


def _merge_motion(primary: Payload, secondary: Payload) -> Payload:
    """`primary` wins every field it has; `secondary` fills its gaps."""
    merged = dict(primary)
    for key, value in secondary.items():
        if merged.get(key) is None and value is not None:
            merged[key] = value
    return merged


def motion_sponsor_payloads(
    aktivitaeten: Iterable[Aktivitaet],
    resolver: MPResolver,
    *,
    wahlperiode: int,
) -> list[Payload]:
    """Sponsorships, grouped into one request per motion.

    **Never derived from `autoren_anzeige`**, which DIP caps at four entries
    with the real total in `autoren_anzahl` (§3.4) — a motion with forty
    co-signatories would arrive as four names and a number, and §3.4 states
    plainly that authorship computed that way systematically under-counts. It
    comes from `/aktivitaet`, one record per MP per document, which is also why
    sponsors arrive over time rather than all at once.

    `role` carries the activity kind rather than `Erstunterzeichner` /
    `Mitunterzeichner`: DIP does not publish the signing order anywhere the
    per-MP feed can see, and inventing a rank would be a claim about seniority
    the source does not make. What it *does* say — that this MP's act was a
    `Kleine Anfrage` — is recorded instead.
    """
    grouped: dict[str, dict[str, Any]] = {}
    for aktivitaet in aktivitaeten:
        vorgang_id = _first_vorgang_id(aktivitaet)
        if vorgang_id is None:
            continue
        internal = resolver.from_dip_person_id(aktivitaet.person_id)
        if internal is None:
            continue
        group = grouped.setdefault(
            vorgang_id,
            {
                "dipVorgangId": vorgang_id,
                "dipDrucksacheId": None,
                "wahlperiode": wahlperiode,
                "sponsors": [],
                "_seen": set(),
            },
        )
        if internal in group["_seen"]:
            continue
        group["_seen"].add(internal)
        group["sponsors"].append({"mpInternalId": internal, "role": aktivitaet.aktivitaetsart})

    return [
        {key: value for key, value in group.items() if key != "_seen"} for group in grouped.values()
    ]


# --- documented contributions and outcomes (ENG-371) ------------------------
#
# An unscored read model, kept apart from scoring on purpose: research
# (report-impact.md §2, §6) found no fair per-MP "impact" number — 0 of 25
# coalition and 0 of 267 government bills name a single author — so what is
# shown is a documented *role* beside a dated *outcome*, and nothing here is
# ever summed, ranked or weighted. Every value below is copied from DIP; the
# only judgement made is which decision record is about the dossier itself.

#: Dossier types the section covers, and the profile filter each belongs to.
#: Passed to DIP as a repeated `f.vorgangstyp` by the backfill, so the keys are
#: the API's own spellings.
DOSSIER_AREAS: dict[str, str] = {
    "Gesetzgebung": "legislative",
    "Antrag": "legislative",
    "Kleine Anfrage": "oversight",
    "Große Anfrage": "oversight",
}

#: The `aktivitaetsart` that evidences a *named signature* on each dossier
#: type's own initiating paper. Exact pairs, not "any activity on the dossier":
#: an `Antrag` activity under a bill's procedure is some other paper (an
#: Entschließungsantrag, say), and labelling it "co-signed the bill" would
#: assert a role the record does not show.
#:
#: Spelled as DIP prints them and folded at the comparison in `_dossier_role`,
#: not stored pre-folded: `casefold` turns `ß` into `ss`, so a value written as
#: `große anfrage` here never equals a folded `Große Anfrage` and that whole
#: oversight type silently loses its signatories.
_SIGNATURE_KINDS: dict[str, str] = {
    "Gesetzgebung": "Gesetzentwurf",
    "Antrag": "Antrag",
    "Kleine Anfrage": "Kleine Anfrage",
    "Große Anfrage": "Große Anfrage",
}

#: Rapporteurs are recorded on committee reports, which exist for bills and
#: motions. An inquiry has no report and so no rapporteur.
_RAPPORTEUR_TYPES = frozenset({"Gesetzgebung", "Antrag"})

#: The initiating paper of each covered type, as `/vorgangsposition` names it.
_FILED_POSITIONS = frozenset({"Antrag", "Gesetzentwurf", "Kleine Anfrage", "Große Anfrage"})

#: Decision tenors that are about *something other than the dossier's own
#: proposal* — an amendment, a resolution tabled alongside, a procedural
#: motion, a change of referral, a Bundesrat step. Each is a real decision, and
#: none of them is this dossier's outcome: an opposition amendment rejected on
#: a bill that then passes must not read as "bill rejected".
_FOREIGN_DECISIONS = (
    "änderungsantrag",
    "entschließung",
    "geschäftsordnung",
    "überweisungsbeschluss",
    "absetzung",
    "wahlvorschlag",
    "stellungnahme",
    "vermittlungsausschuss",
    "zurückverweisung",
    "einwendungen",
    # The Bundesrat refusing consent. Listed because the word `Zustimmung` in
    # it would otherwise read as an adoption — the opposite of what it says.
    "versagung",
)


def _adopted_recommendation(folded: str) -> str | None:
    """What an *adopted* committee recommendation says, or None.

    Only `Annahme der Beschlussempfehlung …` / `Beschlussempfehlung …
    angenommen` adopts it; the words after `Beschlussempfehlung` are its
    content (`auf Ablehnung`). `Ablehnung der Beschlussempfehlung` is the
    chamber *refusing* the recommendation — that says nothing about which way
    the motion went, so it is None rather than read through as the
    recommendation's own verdict. Expects casefolded text.
    """
    head, found, tail = folded.partition("beschlussempfehlung")
    if not found:
        return None
    refused = (
        "ablehnung" in head
        or "abgelehnt" in head
        or "nicht angenommen" in tail
        or tail.lstrip(" ,;:").startswith("abgelehnt")
    )
    adopted = "annahme" in head or "angenommen" in tail
    return tail if adopted and not refused else None


def classify_decision(tenor: str | None, note: str | None) -> str | None:
    """A plenary `beschlusstenor` → what it says about the dossier, or None.

    ## The distinction this exists for

    A motion can end in an *adopted* decision that defeats it: the chamber
    adopts the committee's recommendation **to reject** the motion. DIP writes
    that as `Ablehnung der Vorlage` with the remark `Annahme der
    Beschlussempfehlung auf Ablehnung` (WP21 `322800`), and a rule that looked
    for "Annahme" anywhere would publish a defeated motion as a success. So:

    - a tenor that is itself about the recommendation is never read as the
      motion's adoption — `recommendationAdopted` claims only what it says, and
      `rejectedOnRecommendation` when the record names the rejection;
    - rejection is tested before adoption, as `outcomeTone` does in
      webapp/lib/vote-outcomes.ts, for the same reason;
    - anything unrecognised is None — no `yes > no` style inference.

    `adoptedAmended` (`Annahme in Ausschussfassung`, `… in geänderter Fassung`)
    is kept apart from `adopted` because the text passed is not the text filed.
    """
    # `casefold`, not `lower`: it folds `ß` to `ss`, so the needles are folded
    # the same way rather than trusted to be spelled in their folded form.
    folded = (clean_text(tenor) or "").casefold()
    if not folded or any(needle.casefold() in folded for needle in _FOREIGN_DECISIONS):
        return None
    remark = (clean_text(note) or "").casefold()
    if "beschlussempfehlung" in folded:
        recommendation = _adopted_recommendation(folded)
        if recommendation is None:
            return None
        if "ablehnung" in recommendation or "ablehnung" in remark:
            return "rejectedOnRecommendation"
        return "recommendationAdopted"
    if "ablehnung" in folded or "abgelehnt" in folded:
        on_recommendation = _adopted_recommendation(remark) is not None
        return "rejectedOnRecommendation" if on_recommendation else "rejected"
    if "ausschussfassung" in folded or "geänderter fassung".casefold() in folded:
        return "adoptedAmended"
    if "annahme" in folded or "angenommen" in folded or "zustimmung" in folded:
        return "adopted"
    if folded.startswith("überweisung"):
        return "referred"
    return None


def _paper_event_kind(position: Vorgangsposition) -> str | None:
    """Which dated paper event a Drucksache step is, if it is one we show."""
    if position.dokumentart != "Drucksache":
        return None
    kind = clean_text(position.vorgangsposition) or ""
    if kind in _FILED_POSITIONS:
        return "filed"
    if kind.startswith("Beschlussempfehlung"):
        return "recommendation"
    if kind == "Antwort":
        return "answer"
    return None


def _event(
    vorgang_id: str,
    wahlperiode: int,
    key: str,
    kind: str,
    when: date,
    fundstelle: Fundstelle | None,
    **fields: Any,
) -> Payload:
    """One `dossierEvents` row, every nullable column present (convention 1)."""
    return {
        "dipVorgangId": vorgang_id,
        "wahlperiode": wahlperiode,
        "eventKey": key,
        "kind": kind,
        "date": when.isoformat(),
        "stage": None,
        "tenor": None,
        "outcome": None,
        "note": None,
        "documentNumber": clean_text(fundstelle.dokumentnummer if fundstelle else None),
        "targetDocuments": None,
        "sourceUrl": clean_text(fundstelle.pdf_url if fundstelle else None),
        "gazetteReference": None,
        **fields,
    }


def dossier_event_payloads(
    positions: Iterable[Vorgangsposition], *, wahlperiode: int
) -> Iterator[Payload]:
    """Procedure steps → the dated events of the covered dossiers.

    Events, not a status: a dossier's `beratungsstand` is a mutable label that
    DIP overwrites, where a decision taken on a date stays taken. So each step
    yields what happened on it — filed, recommendation published, government
    answer published, plenary decision — keyed by the step's own id, and the
    profile reads the sequence rather than a success flag.

    `wahlperiode` is a parameter for the reason `committee_referral_payloads`
    gives: `/vorgangsposition` carries none.

    Bundesrat steps are skipped: the client sends `f.zuordnung=BT`, and this
    repeats the filter because a promulgated law's *Bundestag* passage is the
    chamber this site reports on; the gazette entry comes from the Vorgang.
    """
    for position in positions:
        if position.vorgangstyp not in DOSSIER_AREAS or position.zuordnung != "BT":
            continue
        stage = clean_text(position.vorgangsposition)
        kind = _paper_event_kind(position)
        if kind is not None:
            yield _event(
                position.vorgang_id,
                wahlperiode,
                f"pos:{position.id}",
                kind,
                position.datum,
                position.fundstelle,
                stage=stage,
            )
        claimed: dict[str, int] = {}
        for beschluss in position.beschlussfassung:
            outcome = classify_decision(
                beschluss.beschlusstenor, beschluss.abstimm_ergebnis_bemerkung
            )
            if outcome is None:
                continue
            targets = clean_text(beschluss.dokumentnummer)
            # Keyed by step and target paper, not by tenor or list position: a
            # corrected tenor must overwrite the row it corrects rather than
            # leave the old wording beside it, and DIP's array order is not a
            # promise. Two kept decisions on one target in one step — not
            # observed — get an ordinal rather than overwriting each other.
            base = f"pos:{position.id}:decision:{targets or ''}"
            ordinal = claimed.get(base, 0)
            claimed[base] = ordinal + 1
            yield _event(
                position.vorgang_id,
                wahlperiode,
                base if ordinal == 0 else f"{base}:{ordinal}",
                "decision",
                position.datum,
                position.fundstelle,
                stage=stage,
                tenor=clean_text(beschluss.beschlusstenor),
                outcome=outcome,
                note=clean_text(beschluss.abstimm_ergebnis_bemerkung),
                targetDocuments=targets,
            )


def dossier_payload(vorgang: Vorgang) -> Payload | None:
    """A covered procedure → its `dossiers` row; None for any other type.

    `status` is DIP's `beratungsstand` **as observed**, stored for display and
    never read as an outcome: `Verabschiedet` is not `Verkündet`, and the
    dated events are what the profile sentence is built from.
    """
    if vorgang.vorgangstyp not in DOSSIER_AREAS:
        return None
    return {
        "dipVorgangId": vorgang.id,
        "wahlperiode": vorgang.wahlperiode,
        "vorgangstyp": vorgang.vorgangstyp,
        "title": require_text(vorgang.titel, f"Vorgang {vorgang.id}"),
        "status": clean_text(vorgang.beratungsstand),
        "initiative": [text for text in (clean_text(i) for i in vorgang.initiative) if text],
        "date": iso(vorgang.datum),
        "sourceUpdatedAt": vorgang.aktualisiert.isoformat(),
    }


def promulgation_event_payloads(vorgang: Vorgang) -> Iterator[Payload]:
    """`Vorgang.verkuendung[]` → a `promulgation` event per gazette entry.

    Dated by `verkuendungsdatum` only. An entry without one is skipped rather
    than dated by the signing (`ausfertigungsdatum`) or the Vorgang's own
    `datum`, which is not a decision timestamp at all (report-impact §6).
    """
    if vorgang.vorgangstyp not in DOSSIER_AREAS:
        return
    for entry in vorgang.verkuendung:
        if entry.verkuendungsdatum is None:
            continue
        reference = clean_text(entry.fundstelle)
        yield _event(
            vorgang.id,
            vorgang.wahlperiode,
            f"verkuendung:{reference or entry.verkuendungsdatum.isoformat()}",
            "promulgation",
            entry.verkuendungsdatum,
            None,
            sourceUrl=clean_text(entry.pdf_url),
            gazetteReference=reference,
        )


def _dossier_role(aktivitaetsart: str, vorgangstyp: str) -> str | None:
    kind = aktivitaetsart.strip().casefold()
    expected = _SIGNATURE_KINDS.get(vorgangstyp)
    if expected is not None and expected.casefold() == kind:
        return "signatory"
    if kind == "berichterstattung" and vorgangstyp in _RAPPORTEUR_TYPES:
        return "rapporteur"
    return None


def dossier_role_payloads(
    aktivitaeten: Iterable[Aktivitaet], resolver: MPResolver
) -> Iterator[Payload]:
    """Activities → the named roles MPs hold on covered dossiers.

    The same `vorgangsbezug` link `activities.vorgangId` stores, but **every**
    listed procedure rather than the first: one committee report routinely
    covers a bill and the motions debated with it (21/629 → 322244, 322276,
    322316), and the rapporteur is named on all of them. DIP caps the list at
    four (§3.4); `linksTruncated` says when it did, so the profile can say the
    association may be incomplete instead of implying it is not.

    Only a named person record counts. Nothing here fills a corporate filing
    (a Fraktion or the Bundesregierung, with no named authors) with a guessed
    MP, and a chair or speaker is never a fallback for a missing sponsor.
    """
    for aktivitaet in aktivitaeten:
        if aktivitaet.dokumentart != "Drucksache":
            continue
        internal = resolver.from_dip_person_id(aktivitaet.person_id)
        if internal is None:
            continue
        truncated = aktivitaet.vorgangsbezug_anzahl > len(aktivitaet.vorgangsbezug)
        fundstelle = aktivitaet.fundstelle
        seen: set[str] = set()
        for bezug in aktivitaet.vorgangsbezug:
            role = _dossier_role(aktivitaet.aktivitaetsart, bezug.vorgangstyp)
            if role is None or bezug.id in seen:
                continue
            seen.add(bezug.id)
            yield {
                "dipAktivitaetId": aktivitaet.id,
                "dipVorgangId": bezug.id,
                "mpInternalId": internal,
                "wahlperiode": aktivitaet.wahlperiode,
                "role": role,
                "area": DOSSIER_AREAS[bezug.vorgangstyp],
                # The dossier's type and title ride on the role, so a role whose
                # Vorgang has not been fetched yet still renders as what it is.
                "vorgangstyp": bezug.vorgangstyp,
                "title": clean_text(bezug.titel) or bezug.id,
                "aktivitaetsart": aktivitaet.aktivitaetsart,
                "date": aktivitaet.datum.isoformat(),
                "documentNumber": clean_text(fundstelle.dokumentnummer if fundstelle else None),
                "documentType": clean_text(fundstelle.drucksachetyp if fundstelle else None),
                "sourceUrl": clean_text(fundstelle.pdf_url if fundstelle else None),
                "linksTruncated": truncated,
            }


# --- the unified feed -----------------------------------------------------

#: `aktivitaetsart` → the feed's event type. Substring-matched and case-folded,
#: mirroring `bucketFor` in webapp/lib/scoring.ts — for the same reason it is:
#: the field is an open string, so this must be a routing rule with a default
#: rather than a total mapping (§3.5).
EVENT_TYPE_PATTERNS: tuple[tuple[str, str], ...] = (
    # Before `anfrage`, which it contains as a substring: a Zwischenfrage is a
    # spoken intervention during someone else's speech, not a written question.
    ("zwischenfrage", "speech"),
    ("kurzintervention", "speech"),
    ("anfrage", "question"),
    ("rede", "speech"),
    ("erklärung", "speech"),
    ("gesetzentwurf", "bill"),
    ("antrag", "motion"),
    ("entschließung", "motion"),
    ("bericht", "motion"),
)


def event_type_for(aktivitaetsart: str) -> str:
    """Which feed bucket an activity kind belongs in.

    Falls back to `activity` — the feed's own catch-all — rather than dropping
    the event. An unrecognised kind should appear in an MP's timeline labelled
    generically, not vanish from it.
    """
    kind = aktivitaetsart.casefold()
    for needle, event_type in EVENT_TYPE_PATTERNS:
        if needle in kind:
            return event_type
    return "activity"


def activity_event_payloads(
    aktivitaeten: Iterable[Aktivitaet], resolver: MPResolver, *, chamber: str = CHAMBER_BT
) -> Iterator[Payload]:
    """Feed entries derived from the activity backbone.

    `referenceId`/`referenceType` point back at the DIP activity, which is what
    makes re-deriving the feed an upsert rather than a second copy — an event
    with a null `referenceId` cannot be de-duplicated and a re-run appends it
    (webapp/convex/activityEvents.ts).

    A Bundesrat activity is filed as the `activity` catch-all under
    `BUNDESRAT_REFERENCE`, never as `speech`: a `Rede` there is not Bundestag
    speaking, and the feed's "speeches" filter and per-event score both read
    the event type (ENG-366).
    """
    bundesrat = chamber == CHAMBER_BR
    for aktivitaet in aktivitaeten:
        internal = resolver.from_dip_person_id(aktivitaet.person_id)
        if internal is None:
            continue
        kind = clean_text(aktivitaet.aktivitaetsart) or aktivitaet.aktivitaetsart
        yield {
            "mpInternalId": internal,
            "eventType": "activity" if bundesrat else event_type_for(aktivitaet.aktivitaetsart),
            "date": aktivitaet.datum.isoformat(),
            # The activity kind is the headline; the document title is the
            # detail. `aktivitaet.titel` is the MP's name and is used for
            # neither (§3.5). A Bundesrat headline names the chamber: DIP calls
            # the speech `Rede`, exactly as it calls a Bundestag one, and not
            # every surface showing the title (home preview, search reasons,
            # MP timeline) reads `referenceType` to add a label of its own.
            "title": f"{BUNDESRAT_TITLE_PREFIX}{kind}" if bundesrat else kind,
            "description": _activity_description(aktivitaet),
            "referenceId": aktivitaet.id,
            "referenceType": BUNDESRAT_REFERENCE if bundesrat else "dipAktivitaet",
            "wahlperiode": aktivitaet.wahlperiode,
        }


def vote_event_payloads(sheet: VoteSheet, resolver: MPResolver, *, title: str) -> list[Payload]:
    """Feed entries for one ballot — one per MP who was listed.

    Includes absences, because the sheet is the only source that records them
    (§4.2) and "did not vote" is a fact about a sitting an MP's timeline should
    show. The `referenceId` is the ballot's natural key rather than a Convex
    id, so the event de-duplicates without the pipeline holding one.
    """
    reference = f"{sheet.wahlperiode}/{sheet.sitzungnr}/{sheet.abstimmnr}"
    events: list[Payload] = []
    for record in sheet.records:
        internal = resolver.resolve_printed_name(record.name, record.vorname, record.titel)
        if internal is None:
            continue
        events.append(
            {
                "mpInternalId": internal,
                "eventType": "vote",
                "date": require_iso(sheet.date, f"Ballot {sheet.key}"),
                "title": require_text(title, f"Ballot {sheet.key}"),
                "description": record.vote.value,
                "referenceId": reference,
                "referenceType": "voteSheetKey",
                "wahlperiode": sheet.wahlperiode,
            }
        )
    return events


def speech_event_payloads(speeches: Iterable[Payload], *, sitting_title: str) -> list[Payload]:
    """Feed entries for a sitting's speeches, one per MP per sitting.

    Aggregated to the sitting rather than emitted per segment: an MP who was
    interrupted four times produced four rows in `speeches` — correctly, since
    `wordCount` is what scoring uses — but four identical feed entries on one
    day would read as four separate speeches to anyone looking at the timeline.
    """
    totals: dict[str, dict[str, Any]] = {}
    for speech in speeches:
        entry = totals.setdefault(
            speech["mpInternalId"],
            {
                "mpInternalId": speech["mpInternalId"],
                "eventType": "speech",
                "date": speech["protocolDate"],
                "title": require_text(sitting_title, "Sitting"),
                "description": None,
                "referenceId": f"{speech['wahlperiode']}/{speech['sitzungnr']}",
                "referenceType": "sitting",
                "wahlperiode": speech["wahlperiode"],
                "_words": 0,
                "_segments": 0,
            },
        )
        entry["_words"] += speech["wordCount"] or 0
        entry["_segments"] += 1

    events: list[Payload] = []
    for entry in totals.values():
        words = entry.pop("_words")
        segments = entry.pop("_segments")
        entry["description"] = (
            f"{words} Wörter" if segments == 1 else f"{words} Wörter in {segments} Redebeiträgen"
        )
        events.append(entry)
    return events
