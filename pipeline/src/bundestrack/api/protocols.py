"""Plenary protocol XML — speeches and roll-call name lists.

`dserver.bundestag.de/btp/<wp>/<wp><sitzung:03d>.xml`, ~1.2 MB per sitting, no
authentication. This is the only source of speaker-attributed speech data: the
DIP `-text` endpoint returns one flat string per sitting, and segmenting it with
regexes inflates word counts by +53.6 % and misses 35 speakers
(docs/api-research.md §5.1).

Prefer `fundstelle.xml_url` from a DIP `/plenarprotokoll` record over building
the URL — the API supplies it, Bundesrat protocols do not have one at all, and
there is no browsable directory to enumerate (§5.2).

**Coverage:** XML exists from WP18 (22.10.2013) onward; WP1–17 are PDF-only.

The parser walks *direct children in document order* — of each `<rede>`, and of
each agenda item for the turns printed outside any `<rede>` (Fragestunde,
ENG-362) — which is what makes the two attribution rules work:

1. **Re-attribute on every `klasse="redner"` paragraph.** One `<rede>` can hold
   several distinct speakers — Zwischenfragen and Kurzinterventionen — so
   `rede.find(".//redner")` credits the interveners' words to the main speaker.
   Protocol 21/90 has 112 `<rede>` but 197 speaker paragraphs (§5.2).

2. **A bare `<name>` child ends the current speech.** This one is *not* in the
   research, and it was found by reading the XML rather than the document: when
   the chair interrupts mid-`<rede>`, they appear as a `<name>` element —
   `Präsidentin Julia Klöckner:` — with **no `<redner id>`**, and the paragraphs
   that follow are the chair's words, not the speaker's. §5.2 states that
   presidents "self-exclude" because they sit outside any `<rede>`, and 31 of
   them in 21/90 do. But 145 more paragraphs in 21/90 and 177 in 20/177 follow a
   `<name>` *inside* a `<rede>`, and attributing them to the previous speaker
   inflates that sitting by 1 683 and 1 990 words respectively — ~3 %, silently,
   and always in favour of whoever spoke before the chair. `<name>` therefore
   clears the current speaker, and its text is discarded.
"""

from __future__ import annotations

import logging
import re
import xml.etree.ElementTree as ET
from collections.abc import Iterable
from datetime import date
from typing import Any

from bundestrack.api.base import BundestagClient
from bundestrack.models.speeches import (
    SPEAKER_PARAGRAPH_CLASS,
    SPEECH_PARAGRAPH_CLASSES,
    BallotBlock,
    BallotName,
    Protocol,
    SegmentKind,
    Speaker,
    Speech,
)
from bundestrack.models.stammdaten import parse_german_date
from bundestrack.models.votes import Vote

logger = logging.getLogger(__name__)

DOCUMENT_SERVER = "https://dserver.bundestag.de"

#: First Wahlperiode with protocol XML, per the spec's own note on `xml_url`
#: (§5.2). Earlier periods are PDF-only.
FIRST_XML_WAHLPERIODE = 18

#: The appendix's roll-call markers (§4.2). The block is a flat `<p>` sequence
#: with no nesting, so it is read as a state machine.
BALLOT_HEADER = "AL_Vorspann_1"  # starts a new vote block
BALLOT_TOTALS = "AL_Vorspann_2"  # "Abgegebene Stimmen: 606;"
BALLOT_BREAKDOWN = "AL_Vorspann_3"  # "ja: 318"
BALLOT_VOTE = "AL_Ja-Nein-Enth"  # sets the current vote value
BALLOT_PARTY = "AL_Partei"  # sets the current party
BALLOT_NAME = "AL_Namen"  # one MP

#: Vote labels as printed in the appendix → the shared vocabulary.
#: ⚠ There is deliberately no `absent` entry: the XML lists only MPs who *cast*
#: a vote, so absences are unrecoverable from this route (§4.2).
BALLOT_VOTE_VALUES = {"Ja": Vote.YES, "Nein": Vote.NO, "Enthalten": Vote.ABSTAIN}

_NUMBER = re.compile(r"(\d+)")

#: The closing line of a *vorläufige* protocol (ENG-365), as printed on every
#: provisional XML in WP19–21 (34 of 566 local files): "Der gesamte und damit
#: endgültige Stenografische Bericht der 14. Sitzung wird am 1. Juli 2025
#: veröffentlicht." It appears twice — as the last agenda item's `klasse="Ende"`
#: paragraph and again in the annex — and WP19 spells it with a soft hyphen and
#: without the space after the sitting number (`55.Sitzung wird am 16.Oktober`).
PROVISIONAL_MARKER = re.compile(
    r"gesamte\s+und\s+damit\s+endgültige\s+Stenografische\s+Bericht"
    r".*?wird\s+am\s+(\d{1,2})\.\s*([A-Za-zÄäÖöÜü]+)\s*(\d{4})",
    re.DOTALL,
)

#: German month names, for the date the provisional marker promises.
GERMAN_MONTHS = {
    name: number
    for number, name in enumerate(
        (
            "januar",
            "februar",
            "märz",
            "april",
            "mai",
            "juni",
            "juli",
            "august",
            "september",
            "oktober",
            "november",
            "dezember",
        ),
        start=1,
    )
}

#: The agenda headings that mark question time, printed as the item's first few
#: title paragraphs. A Fragestunde item is headed `<p klasse="T_fett">Fragestunde
#: </p>` (or `T_NaS` / `T_ZP_NaS`) and prints its turns *outside* `<rede>`; a
#: Regierungsbefragung is headed `Befragung der Bundesregierung` and prints them
#: *inside* `<rede>` — 13 030 `<rede>` and 19 bare turns across its 152 WP19–21
#: items, against 0 `<rede>` in the 151 Fragestunde items. 20/136 TOP 1 carries
#: both headings, in that order.
FRAGESTUNDE_HEADING = "Fragestunde"
REGIERUNGSBEFRAGUNG_HEADING = "Befragung der Bundesregierung"


def normalise_text(value: str | None) -> str:
    """Collapse whitespace, including the non-breaking spaces this source uses.

    `\xa0` appears inside party labels (`BÜNDNIS\xa090/ DIE GRÜNEN`), names
    (`Dr.\xa0Reza Asghari`) and agenda ids, and breaks naive matching wherever it
    survives (§4.2). `.split()` treats it as whitespace, so this normalises and
    collapses in one pass.
    """
    if not value:
        return ""
    return " ".join(value.split())


def protocol_xml_url(wahlperiode: int, sitzungnr: int) -> str:
    """Reconstruct a protocol XML URL (§8).

    For validation and for the rare record with no `fundstelle.xml_url`; the API
    is the source of truth otherwise.
    """
    return f"{DOCUMENT_SERVER}/btp/{wahlperiode}/{wahlperiode}{sitzungnr:03d}.xml"


class ProtocolClient(BundestagClient):
    """Fetches and parses plenary protocol XML.

    Parsing is a pure function of the bytes, so `parse` is a static method and
    every test runs against a recorded fixture rather than the network.
    """

    def fetch(self, url: str) -> Protocol:
        """Download and parse one protocol."""
        return self.parse(self.get_bytes(url))

    def fetch_for_sitting(self, wahlperiode: int, sitzungnr: int) -> Protocol:
        if wahlperiode < FIRST_XML_WAHLPERIODE:
            raise ValueError(
                f"No protocol XML exists for Wahlperiode {wahlperiode}; "
                f"XML starts at WP{FIRST_XML_WAHLPERIODE} (docs/api-research.md §5.2)."
            )
        return self.fetch(protocol_xml_url(wahlperiode, sitzungnr))

    # -- parsing -----------------------------------------------------------

    @staticmethod
    def parse(data: bytes | str) -> Protocol:
        """Parse a protocol into speeches and ballot blocks."""
        root = ET.fromstring(data) if isinstance(data, str) else ET.fromstring(data.decode("utf-8"))
        return ProtocolClient.parse_root(root)

    @staticmethod
    def parse_root(root: ET.Element) -> Protocol:
        # From the root attributes, never from `<rede id>`: that id packs the
        # sitting number without zero-padding, so `ID219000100` (WP21/90) and
        # `ID2017700100` (WP20/177) cannot be split unambiguously (§5.2).
        wahlperiode = int(root.get("wahlperiode") or 0)
        sitzungnr = int(root.get("sitzung-nr") or 0)
        sitting_date = parse_german_date(root.get("sitzung-datum"))

        provisional, final_expected = provisional_status(root)
        return Protocol(
            wahlperiode=wahlperiode,
            sitzungnr=sitzungnr,
            date=sitting_date,
            start_time=root.get("sitzung-start-uhrzeit"),
            end_time=root.get("sitzung-ende-uhrzeit"),
            location=root.get("sitzung-ort"),
            provisional=provisional,
            final_expected=final_expected,
            speeches=ProtocolClient._parse_speeches(root, wahlperiode, sitzungnr, sitting_date),
            ballots=ProtocolClient._parse_ballots(root, wahlperiode, sitzungnr, sitting_date),
        )

    @staticmethod
    def _parse_speeches(
        root: ET.Element, wahlperiode: int, sitzungnr: int, sitting_date: date | None
    ) -> list[Speech]:
        """Extract one segment per speaker turn, in document order.

        Two places hold speaker turns, and both are walked:

        1. **`<rede>` elements** — debate speeches, wherever they sit. 17 of 112
           in 21/90 live under `<anlagen>` rather than the agenda tree: *zu
           Protokoll gegebene Reden* and written statements under §31 GO-BT,
           submitted for the record and never delivered (§5.2). They are tagged
           `zu_protokoll` rather than filtered, so whether they count stays the
           caller's decision.
        2. **Turns directly under `<tagesordnungspunkt>` or `<sitzungsbeginn>`**,
           outside any `<rede>` (ENG-362). Fragestunde is recorded this way: the
           asking MP and the answering Parl. Staatssekretär alternate as bare
           `<p klasse="redner">` paragraphs between the chair's `<name>` lines.
           Walking `<rede>` alone dropped every one of them — 64 turns and 6 266
           words in 21/85. The same two attribution rules apply, so the walk
           is shared.

        Every turn's `kind` is its agenda item's question-time heading when it
        has one — `FRAGESTUNDE` or `REGIERUNGSBEFRAGUNG`, inside `<rede>` or
        not — and otherwise `REDE` inside a `<rede>`, `OTHER` outside one.

        `speech_index` counts across both in document order, so a sitting's
        numbering changes the first time it is re-parsed with this — which is
        why every ingest prunes the sitting to its new parse afterwards
        (`ConvexLoader.prune_sitting_speeches`).
        """
        topics = _topic_by_rede(root)
        speeches: list[Speech] = []
        visited: set[int] = set()

        def walk(
            children: Iterable[ET.Element],
            *,
            rede: ET.Element | None,
            topic: str | None,
            question_time: SegmentKind | None,
            zu_protokoll: bool,
        ) -> None:
            speaker: Speaker | None = None
            buffer: list[str] = []
            # Question time is a property of the agenda item, not of the XML
            # nesting: a Regierungsbefragung prints its turns inside `<rede>`,
            # a Fragestunde outside one, and both are question time. Outside
            # it, the structure decides.
            kind = question_time or (SegmentKind.REDE if rede is not None else SegmentKind.OTHER)

            def flush() -> None:
                if speaker is None or not buffer:
                    return
                speeches.append(
                    Speech(
                        rede_id=rede.get("id") if rede is not None else None,
                        speaker=speaker,
                        text=" ".join(buffer),
                        wahlperiode=wahlperiode,
                        sitzungnr=sitzungnr,
                        protocol_date=sitting_date,
                        speech_index=len(speeches),
                        topic=topic,
                        zu_protokoll=zu_protokoll,
                        kind=kind,
                    )
                )

            # Direct children only, in document order — the ordering is the
            # attribution. `<kommentar>` (applause and heckling by *other*
            # people) and `<zitat>` are skipped by not matching any branch.
            for child in children:
                if child.tag == "rede":
                    # Outside-`<rede>` text never carries across one: whoever
                    # spoke before the element is not who speaks after it.
                    visited.add(id(child))
                    flush()
                    buffer = []
                    speaker = None
                    walk(
                        child,
                        rede=child,
                        topic=topics.get(id(child)),
                        question_time=question_time,
                        zu_protokoll=zu_protokoll,
                    )
                elif rede is None and (heading := _question_time_heading(child)) is not None:
                    # An agenda item's heading, which precedes its turns. One
                    # item can carry two: 20/136 TOP 1 is a Befragung (in
                    # `<rede>`) and then, under a second heading, a Fragestunde
                    # (outside it) — so the kind follows document order.
                    flush()
                    buffer = []
                    question_time = heading
                    kind = heading
                elif child.tag == "p" and child.get("klasse") == SPEAKER_PARAGRAPH_CLASS:
                    flush()
                    buffer = []
                    speaker = _parse_speaker(child)
                elif child.tag == "name":
                    # The chair. Everything after this belongs to them, not to
                    # the speaker — see the module docstring, finding 2.
                    # Clearing the speaker discards it.
                    flush()
                    buffer = []
                    speaker = None
                elif child.tag == "p" and child.get("klasse") in SPEECH_PARAGRAPH_CLASSES:
                    text = normalise_text("".join(child.itertext()))
                    if text:
                        buffer.append(text)
            flush()

        verlauf = root.find("sitzungsverlauf")
        for block in verlauf if verlauf is not None else ():
            if block.tag not in ("sitzungsbeginn", "tagesordnungspunkt"):
                continue
            walk(
                block,
                rede=None,
                topic=normalise_text(block.get("top-id")) or None,
                question_time=None,
                zu_protokoll=False,
            )

        # Annex speeches last, as they are printed — and, as a safety net, any
        # `<rede>` the agenda walk did not reach. Across 566 WP19–21 protocols
        # every `<rede>` is a direct child of a `<tagesordnungspunkt>` or an
        # `<anlagen-text>`, so the net catches nothing today; it is what keeps a
        # format change from silently dropping speeches the old `root.iter`
        # walk would have found. Annex text is never a bare turn (0 speaker
        # paragraphs outside `<rede>` under `<anlagen>`), so only `<rede>` is
        # walked there.
        written = {id(r) for r in root.findall(".//anlagen//rede")}
        for rede in root.iter("rede"):
            if id(rede) in visited:
                continue
            walk(
                rede,
                rede=rede,
                topic=topics.get(id(rede)),
                question_time=None,
                zu_protokoll=id(rede) in written,
            )

        return speeches

    @staticmethod
    def _parse_ballots(
        root: ET.Element, wahlperiode: int, sitzungnr: int, sitting_date: date | None
    ) -> list[BallotBlock]:
        """Read the roll-call name lists out of the appendix (§4.2).

        A state machine over a flat `<p>` sequence: `AL_Vorspann_1` opens a
        block, `AL_Ja-Nein-Enth` sets the current vote, `AL_Partei` the current
        party, and each `AL_Namen` is one MP under both.

        ⚠ Absences are **not** here. The list covers only MPs who cast a vote,
        so a ballot reconstructed from XML alone reports every absence as if it
        never happened — the XLSX sheets remain authoritative (§4.2).
        """
        blocks: list[BallotBlock] = []
        current: dict[str, Any] | None = None
        vote_label: str | None = None
        party: str | None = None

        for paragraph in root.iter("p"):
            klasse = paragraph.get("klasse") or ""
            if not klasse.startswith("AL_"):
                continue
            text = normalise_text("".join(paragraph.itertext()))

            if klasse == BALLOT_HEADER:
                if current:
                    blocks.append(_finish_block(current, wahlperiode, sitzungnr, sitting_date))
                current = {"title": text, "names": []}
                vote_label = party = None
            elif current is None:
                # Names before any header would have no block to belong to.
                continue
            elif klasse == BALLOT_TOTALS:
                if (match := _NUMBER.search(text)) and "total" not in current:
                    current["total"] = int(match.group(1))
            elif klasse == BALLOT_BREAKDOWN:
                _record_breakdown(current, text)
            elif klasse == BALLOT_VOTE:
                vote_label = text
                if text not in BALLOT_VOTE_VALUES:
                    # The appendix's vocabulary is small and closed (§4.2), so an
                    # unknown label means the format moved. Log it and drop the
                    # block's remaining names rather than file them under a
                    # guessed vote.
                    logger.warning(
                        "Unknown ballot vote label %r — names under it are skipped", text
                    )
            elif klasse == BALLOT_PARTY:
                party = text
            elif klasse == BALLOT_NAME and vote_label in BALLOT_VOTE_VALUES:
                current["names"].append(
                    BallotName(
                        name=text,
                        fraktion=party,
                        vote=BALLOT_VOTE_VALUES[vote_label],
                        vote_label=vote_label,
                    )
                )

        if current:
            blocks.append(_finish_block(current, wahlperiode, sitzungnr, sitting_date))
        return blocks


def provisional_status(root: ET.Element) -> tuple[bool, date | None]:
    """Whether a protocol is the provisional version, and until when (ENG-365).

    `(False, None)` for a final protocol; `(True, date)` for a provisional one,
    with the date its closing line promises the final version for, or `(True,
    None)` when that date cannot be read. Only `<p>` text is searched, and the
    marker is the Bundestag's own boilerplate rather than prose a speaker
    would say.
    """
    for paragraph in root.iter("p"):
        # The soft hyphen (U+00AD) is not whitespace to `.split()`, and WP19
        # prints one inside `­veröffentlicht`.
        text = normalise_text("".join(paragraph.itertext()).replace("\xad", ""))
        if "endgültige Stenografische Bericht" not in text:
            continue
        return True, _promised_date(text)
    return False, None


def _promised_date(text: str) -> date | None:
    match = PROVISIONAL_MARKER.search(text)
    if not match:
        return None
    day, month_name, year = match.groups()
    month = GERMAN_MONTHS.get(month_name.casefold())
    if month is None:
        return None
    try:
        return date(int(year), month, int(day))
    except ValueError:
        return None


def _question_time_heading(element: ET.Element) -> SegmentKind | None:
    """The question-time kind an agenda heading opens, or None for any other element.

    Read from the item's title paragraphs (`klasse` starting `T_`), not from
    its prose: a debate *about* the Fragestunde rules mentions the word in a
    longer title (`hier: Abschaffung der Fragestunde`) and is not one. Across
    WP19–21 no such heading sits inside a `<rede>`, and only one follows a turn
    in its item (20/136, see `_parse_speeches`).
    """
    if element.tag != "p" or not (element.get("klasse") or "").startswith("T_"):
        return None
    title = normalise_text("".join(element.itertext()))
    if title == FRAGESTUNDE_HEADING:
        return SegmentKind.FRAGESTUNDE
    if title.startswith(REGIERUNGSBEFRAGUNG_HEADING):
        return SegmentKind.REGIERUNGSBEFRAGUNG
    return None


def _parse_speaker(paragraph: ET.Element) -> Speaker | None:
    """Read the speaker out of a `klasse="redner"` paragraph.

    The id is the 8-digit **Stammdaten** id — the join key to the roster, and a
    404 against DIP `/person` (§5.2, §7).
    """
    redner = paragraph.find("redner")
    if redner is None:
        return None
    name = redner.find("name")
    if name is None:
        return Speaker(id=redner.get("id"))
    return Speaker(
        id=redner.get("id"),
        vorname=normalise_text(name.findtext("vorname")) or None,
        nachname=normalise_text(name.findtext("nachname")) or None,
        fraktion=normalise_text(name.findtext("fraktion")) or None,
        rolle=normalise_text(name.findtext("rolle/rolle_lang")) or None,
    )


def _topic_by_rede(root: ET.Element) -> dict[int, str]:
    """Map each `<rede>` to its agenda item.

    Keyed by `id()` because `ElementTree` elements are unhashable-by-value and
    two agenda items can carry the same `top-id` text. `<top-titel>` is never
    populated (0/17 checked, §5.2), so `@top-id` — `Tagesordnungspunkt 22`,
    `Zusatzpunkt 28, 29` for a merged debate — is the available label.
    """
    topics: dict[int, str] = {}
    for item in root.iter("tagesordnungspunkt"):
        label = normalise_text(item.get("top-id")) or None
        if not label:
            continue
        for rede in item.iter("rede"):
            topics[id(rede)] = label
    return topics


def _record_breakdown(block: dict[str, Any], text: str) -> None:
    """Parse one `ja:\t318` line from a ballot header."""
    match = _NUMBER.search(text)
    if not match:
        return
    count = int(match.group(1))
    label = text.split(":")[0].strip().casefold()
    if label.startswith("ja"):
        block["yes"] = count
    elif label.startswith("nein"):
        block["no"] = count
    elif label.startswith("enthalt"):
        block["abstain"] = count


def _finish_block(
    block: dict[str, Any], wahlperiode: int, sitzungnr: int, sitting_date: date | None
) -> BallotBlock:
    return BallotBlock(
        wahlperiode=wahlperiode,
        sitzungnr=sitzungnr,
        protocol_date=sitting_date,
        title=block.get("title"),
        announced_total=block.get("total"),
        announced_yes=block.get("yes"),
        announced_no=block.get("no"),
        announced_abstain=block.get("abstain"),
        names=block["names"],
    )
