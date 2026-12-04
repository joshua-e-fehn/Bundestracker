"""bundestag.de MP pages — the official portraits, and what contact data exists.

**This module supersedes docs/api-research.md §6.5.** That section concluded
that "no official Bundestag portrait API or bulk image source was found", noted
that the profile pages "could not be inspected (WAF 303)" so the URL pattern was
"unverified", and settled on Wikimedia Commons via Wikidata at **36.5 %** of
WP21. All three points were re-tested live on 2026-07-27 and the first two no
longer hold:

- The MP listing at `AJAX_LIST_URL` is reachable and answers 200. It is the same
  `/ajax/filterlist/` machinery the vote listing uses (`api.votes`), which is
  presumably why the earlier pass — looking at `/abgeordnete/biografien` itself —
  did not find it.
- It carries a portrait for **639 of 639** WP21 MPs. Every one of the 639 also
  carries a photographer credit.
- `robots.txt` allows both `/ajax/` and `/resource/image/`.

§6.5's *third* point stands and is the constraint this module is built around:
these portraits are **photographer-credited, not open-licensed**, so
`MPPortrait` carries the credit as a required field beside the URL. The images
are hotlinked and never rehosted — verified to serve with no referer check, an
`ETag` and `max-age=3600`.

## Two endpoints, deliberately used at different rates

The listing gives every portrait in ~27 requests. The per-MP biography page
gives contact details and social profiles, and costs one ~280 KB request each —
630 of them, sequentially, against a WAF that counts bytes as well as requests
(§2.6). So `iter_profiles` is cheap enough for every sync and `fetch_contact` is
not; `pipeline.sync` fetches the latter only for MPs whose contact data is
missing or stale.

## What is not here, because it is not published

**No per-member email address and no telephone number is published by the member
directory.** `MDB_STAMMDATEN.DTD` declares `BIOGRAFISCHE_ANGABEN` with no contact
elements at all — the 15.3 MB dump contains one `@` character in total — and an
audit on 2026-07-31 read **110 biography pages** (60 consecutive from `Abdi`,
plus every 13th of all 639 so that every Fraktion is covered): zero addresses and
zero numbers on every one. What the Bundestag offers instead is a web contact
form, which `MPContact.form_url` records.

⚠ **The only `mailto:` on a biography page is not a contact.** Every page carries
`data-share-mail='mailto:?subject=Empfehlung…'` in the page chrome — the
share-this-article control, with an **empty recipient**. It is on all 110 sampled
pages and it is the one thing here that a `mailto:` grep will find, so anyone
re-testing this claim should expect it. `tests/test_mp_profiles.py` pins that the
parser does not read it.

⚠ **The claim is about this source, not about the parliament.** The same audit
followed the *officially linked* member websites — the `Homepage` this parser
collects — and found `@bundestag.de` addresses on 69.8 % of 53 reachable sites
and telephone numbers on 50.9 %; the Bundestag also prints its own switchboard,
`+49 (0)30 227-0`, on its imprint. None of that is ingested, and deliberately so:
20 of those 53 sites list *several* `@bundestag.de` addresses — constituency
office (`.wk`), individual staffers (`.maNN`; one member lists four) — with
nothing marking which belongs to the member, a naive sweep also picks up party
press and vendor addresses, and some members ROT13-obfuscate theirs precisely to
defeat collection. Choosing one would be inventing an answer the source did not
give, against members who signalled they did not want it collected. See
docs/api-research.md §6.6.

⚠ **The listing publishes no MP id.** It prints `"Nachname, Vorname"` and
nothing else, so this joins to the roster by name (§7.1) —
`models.enrichment.normalise_printed_name` prepares the string and
`pipeline.join.MPResolver` matches it. 635 of 639 resolve, none ambiguously.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Iterator
from html.parser import HTMLParser
from typing import Any

from bundestrack.api.base import BundestagAPIError, BundestagClient
from bundestrack.models.enrichment import (
    MPContact,
    MPPortrait,
    MPProfileLink,
    SocialProfile,
)

logger = logging.getLogger(__name__)

BASE_URL = "https://www.bundestag.de"

#: The MP listing. The trailing `1040594-1040594` is the CMS module id, taken
#: from the `data-dataloader-url` attribute on `/abgeordnete/biografien`. It has
#: been stable, but it is a CMS id rather than a documented route, so a 404 here
#: means "look at that attribute again", not "the MPs are gone".
AJAX_LIST_URL = f"{BASE_URL}/ajax/filterlist/de/abgeordnete/biografien/1040594-1040594"

#: MPs per listing request — *requested*. The server does not honour it: it
#: serves 12 and prints `data-limit="12"` whatever is asked for (24, 50 and 100
#: were all tried live on 2026-07-27). Kept as a parameter because it costs
#: nothing and the cap is the CMS's choice rather than a documented contract,
#: but `iter_profiles` strides by what actually came back — see the ⚠ there.
LIST_PAGE_SIZE = 24

#: Stop after this many MPs even if the listing keeps answering. The real
#: listing ends at 639; this is a runaway guard, not the contract.
MAX_LIST_ENTRIES = 2_000

#: The Bundestag's *own* social accounts, which appear in the page footer of
#: every biography page.
#:
#: ⚠ Without this filter every MP inherits the Bundestag's Instagram and
#: Mastodon as if they were their own. `BiographyParser` also scopes link
#: collection to the `<aside>`, so this is the second of two defences: the
#: structural one would survive a footer redesign, this one survives the
#: Bundestag moving its accounts into the sidebar.
SITE_WIDE_SOCIALS = frozenset(
    {
        "https://www.instagram.com/bundestag/",
        "https://www.instagram.com/bundestagspraesidentin/",
        "https://social.bund.de/@bundestag",
        "https://social.bund.de/@hib_Nachrichten",
    }
)

#: The section headings in the biography `<aside>`, as the page spells them.
#: Matched on the heading text rather than on position, because the Fraktion
#: logo block above them carries no heading and would shift every index by one.
OFFICE_HEADING = "abgeordnetenbüro"
CONSTITUENCY_HEADING = "wahlkreisbüro"
PROFILES_HEADING = "profile im internet"

#: How the credit is printed under a portrait: `(© Sanae Abdi/SPD-Fraktion)`.
#: The parentheses and the symbol are chrome; the name inside is the credit.
_CREDIT = re.compile(r"^\(?\s*(?:©|&copy;)\s*(.*?)\s*\)?$", re.S)

#: The response header carrying the listing's total — `hits-count: 640`.
#: Until the 2026 redesign this was `data-hits` in the body; it is now a header
#: only, next to `loaded-count` (the entries on this page).
HITS_HEADER = "hits-count"


def absolute(url: str | None) -> str | None:
    """A page-relative href → an absolute one.

    The listing prints absolute URLs and the biography pages print relative
    ones, for the same links. Normalising here means nothing downstream has to
    know which page a URL came from.
    """
    if not url:
        return None
    url = url.strip()
    if not url or url.startswith(("http://", "https://")):
        return url or None
    return f"{BASE_URL}/{url.lstrip('/')}"


class ListingUnreadable(BundestagAPIError):
    """The MP listing answered, but nothing in it parsed as an MP.

    Raised rather than treated as the end of the listing. The listing always
    has ~640 entries, so an empty first page is never the real answer: it is a
    markup change, a WAF body that came back 200, or a moved endpoint. Before
    this was raised, the CMS redesign turned every daily sync into "0 listed
    MPs" for months with every run reporting success (ENG-327).
    """


#: Teaser blocks whose next `<p>` carries a field, keyed by the block's class.
_TEXT_BLOCKS = {
    "e-teaserCardProfile__title": "name",
    "e-teaserCardProfile__text": "fraktion",
    "e-pictureCompact__infoText": "credit",
}


def _srcset_1x(srcset: str) -> str | None:
    """The `1x` candidate of a `srcset`, or its first one if none is marked."""
    candidates = [part.split() for part in srcset.split(",") if part.strip()]
    for candidate in candidates:
        if len(candidate) > 1 and candidate[1] == "1x":
            return candidate[0]
    return candidates[0][0] if candidates else None


class MPListParser(HTMLParser):
    """Pulls MP teasers out of the listing fragment.

    `html.parser` rather than BeautifulSoup or lxml, matching `VoteListParser`
    in api/votes.py: the fragment is a flat sequence of teaser cards and a
    streaming parser reads it without another dependency.

    One entry per `<article class="e-teaserCardProfile">`. This is the markup
    the Bundestag's CMS redesign introduced, which went live some time between
    2026-07-31 and 2026-10-21 (ENG-327). Within a card:

    - the `e-teaserCardProfile__link` anchor's `href` is the biography page;
    - the `<p>` in `e-teaserCardProfile__title` is the printed name, in
      `"Nachname, Vorname"` form, and the one in `e-teaserCardProfile__text`
      is the Fraktion;
    - the portrait is the first `<source srcset>` in the `<picture>`, taking its
      `1x` candidate (282×376). Never the `<img src>`, which is a grey
      placeholder: a parser reading `src` gets 640 identical images and no error;
    - the credit is the `<p>` carrying the © inside `e-pictureCompact__infoText`.
      The other `<p>` there is the MP's name.
    """

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.entries: list[MPProfileLink] = []
        self._teaser: dict[str, Any] | None = None
        self._block: str | None = None
        self._capture: str | None = None
        self._buffer: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attributes = dict(attrs)
        classes = (attributes.get("class") or "").split()

        if tag == "article" and "e-teaserCardProfile" in classes:
            self._teaser = {
                "name": None,
                "url": None,
                "image": None,
                "credit": None,
                "fraktion": None,
            }
            self._block = None
            return
        if self._teaser is None:
            return

        if tag == "div":
            self._block = next((_TEXT_BLOCKS[c] for c in classes if c in _TEXT_BLOCKS), None)
        elif tag == "a" and "e-teaserCardProfile__link" in classes:
            self._teaser["url"] = absolute(attributes.get("href"))
        elif tag == "source" and self._teaser["image"] is None:
            self._teaser["image"] = absolute(_srcset_1x(attributes.get("srcset") or ""))
        elif tag == "p" and self._block:
            self._capture = self._block
            self._buffer = []

    def handle_data(self, data: str) -> None:
        if self._capture:
            self._buffer.append(data)

    def handle_endtag(self, tag: str) -> None:
        if self._teaser is None:
            return

        if tag == "p" and self._capture:
            text = " ".join("".join(self._buffer).split())
            if self._capture == "credit":
                # Two `<p>`s share the block: the MP's name, then the credit.
                # The credit is the one carrying the ©.
                if (match := _CREDIT.match(text)) and match.group(1):
                    self._teaser["credit"] = match.group(1)
            elif text and self._teaser[self._capture] is None:
                self._teaser[self._capture] = text
            self._capture = None
            self._buffer = []
        elif tag == "article":
            self._flush()

    def _flush(self) -> None:
        teaser, self._teaser = self._teaser, None
        self._block = None
        if teaser is None or not teaser["name"] or not teaser["url"]:
            return
        portrait = None
        if teaser["image"] and teaser["credit"]:
            portrait = MPPortrait(url=teaser["image"], credit=teaser["credit"])
        elif teaser["image"]:
            # Deliberately dropped rather than shown uncredited: §6.5's licensing
            # warning is the whole reason `credit` is required on `MPPortrait`.
            # All 639 sampled had one, so this is a change in the source.
            logger.warning(
                "Portrait for %r has no photographer credit — skipping it. These images are "
                "credited rather than open-licensed (docs/api-research.md §6.5).",
                teaser["name"],
            )
        self.entries.append(
            MPProfileLink(
                printed_name=teaser["name"],
                profile_url=teaser["url"],
                portrait=portrait,
                fraktion=teaser["fraktion"],
            )
        )


class BiographyParser(HTMLParser):
    """Pulls the contact block out of one MP's biography page.

    **Scoped to the `<aside>`.** That is not tidiness: the page footer lists the
    Bundestag's own Instagram and Mastodon accounts in markup identical to the
    MP's, so a parser reading the whole document gives all 630 MPs the
    Bundestag's socials. `SITE_WIDE_SOCIALS` is the belt to this braces.

    Within the aside, sections are identified by their `<h2>` text rather than
    by position — the Fraktion logo block above them has no heading, so any
    index-based rule is off by one.
    """

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.form_url: str | None = None
        self.constituency_office: str | None = None
        self.homepage: str | None = None
        self.socials: list[SocialProfile] = []
        self._in_aside = False
        self._section: str | None = None
        self._capture: str | None = None
        self._buffer: list[str] = []
        self._seen: set[str] = set()

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attributes = dict(attrs)
        if tag == "aside":
            self._in_aside = True
            return
        if not self._in_aside:
            return

        if tag == "h2":
            self._capture = "heading"
            self._buffer = []
        elif tag == "p" and self._section == CONSTITUENCY_HEADING:
            self._capture = "address"
            self._buffer = []
        elif tag == "br" and self._capture == "address":
            # `<br>` separates address lines *and*, doubled, separates two
            # offices. Preserved as newlines so the UI can render either.
            self._buffer.append("\n")
        elif tag == "a":
            self._link(attributes)

    def _link(self, attributes: dict[str, str | None]) -> None:
        href = (attributes.get("href") or "").strip()
        if not href:
            return
        if "/services/formular/contactform" in href:
            self.form_url = absolute(href)
            return
        if self._section != PROFILES_HEADING:
            return
        url = absolute(href)
        # Trailing whitespace inside an href occurs in the source
        # (`https://x.com/B_Treuheit `), so the strip in `absolute` matters here.
        if not url or url in SITE_WIDE_SOCIALS or url in self._seen:
            return
        label = (attributes.get("title") or "").strip()
        if not label:
            return
        self._seen.add(url)
        if label.casefold() == "homepage" and self.homepage is None:
            self.homepage = url
        else:
            self.socials.append(SocialProfile(platform=label, url=url))

    def handle_data(self, data: str) -> None:
        if self._capture:
            self._buffer.append(data)

    def handle_endtag(self, tag: str) -> None:
        if tag == "aside":
            self._in_aside = False
            self._section = None
            return
        if not self._in_aside or not self._capture:
            return

        if tag == "h2" and self._capture == "heading":
            self._section = " ".join("".join(self._buffer).split()).casefold() or None
        elif tag == "p" and self._capture == "address":
            # Whitespace is collapsed per line, not across them: the line breaks
            # are the address's structure.
            lines = [" ".join(line.split()) for line in "".join(self._buffer).split("\n")]
            text = "\n".join(line for line in lines if line)
            if text and self.constituency_office is None:
                self.constituency_office = text
        self._capture = None
        self._buffer = []

    def contact(self) -> MPContact:
        return MPContact(
            form_url=self.form_url,
            constituency_office=self.constituency_office,
            homepage=self.homepage,
            socials=tuple(self.socials),
        )


def parse_listing(html: str) -> list[MPProfileLink]:
    """Parse one page of the MP listing into its entries."""
    parser = MPListParser()
    parser.feed(html)
    return parser.entries


def parse_biography(html: str) -> MPContact:
    """Parse one MP's biography page into what it publishes about contact."""
    parser = BiographyParser()
    parser.feed(html)
    return parser.contact()


class MPProfileClient(BundestagClient):
    """Reads MP portraits and contact details off bundestag.de.

    Behind the Enodia WAF like every other `bundestag.de` host, so it inherits
    `BundestagClient`'s sequential pacing — see api/base.py for why that is
    load-bearing.
    """

    def __init__(self, *, base_url: str = BASE_URL, **kwargs: Any) -> None:
        super().__init__(base_url=base_url, **kwargs)

    def iter_profiles(
        self, *, limit: int = LIST_PAGE_SIZE, max_entries: int = MAX_LIST_ENTRIES
    ) -> Iterator[MPProfileLink]:
        """Every MP in the listing, with their portrait.

        Stops on the `hits-count` response header, falling back to an empty
        page. Past its end the listing answers an empty 200 rather than an
        error (as the vote listing does, api/votes.py), but it also publishes
        the total, so the arithmetic runs first and the empty page is the
        safety net.

        ⚠ **An empty listing raises `ListingUnreadable`; it is not "no MPs".**
        The chamber always has members, so a walk that yields nothing means
        this parser no longer reads the page. Returning quietly is how the CMS
        redesign gave every daily sync "0 listed MPs" with a success outcome,
        and no new member got a portrait (ENG-327). A WAF challenge already
        raises `RateLimited` from `request`.

        ⚠ **The offset advances by what came back, not by what was asked for.**
        The server caps the page at 12 and ignores `limit` entirely — it
        answers `loaded-count: 12` to a request for 24, 50 or 100 alike. Striding
        by the requested `limit` therefore skips every page the server did not
        fill: measured live on 2026-07-27, `limit=24` walked offsets 0, 24,
        48 … and returned **324 of 639** MPs, silently, because each response
        was a valid non-empty page and the total never disagreed. Advancing by
        the number of entries makes the stride the server's, whatever it decides
        that is.
        """
        offset = 0
        seen = 0
        total: int | None = None
        while seen < max_entries:
            response = self.request("GET", AJAX_LIST_URL, params={"limit": limit, "offset": offset})
            hits = response.headers.get(HITS_HEADER, "").strip()
            if hits.isdigit():
                total = int(hits)
            entries = parse_listing(response.text)
            if not entries:
                break
            for entry in entries:
                yield entry
                seen += 1
            offset += len(entries)
            if total is not None and seen >= total:
                break

        if seen == 0:
            raise ListingUnreadable(
                f"The MP listing at {AJAX_LIST_URL} parsed to no MPs "
                f"({HITS_HEADER}: {total if total is not None else 'absent'}). "
                "The markup has probably changed; see MPListParser."
            )
        if total is not None and seen < total:
            logger.warning(
                "The MP listing stopped at %d of the %d MPs it reports — portraits for the "
                "rest are not refreshed this run.",
                seen,
                total,
            )

    def fetch_contact(self, profile_url: str) -> MPContact:
        """One MP's contact block.

        ⚠ ~280 KB per call, one MP at a time. `pipeline.sync` calls this only
        for MPs whose contact data is missing or stale — fetching all 630 every
        sync is ~12 minutes and ~175 MB through a WAF that counts both (§2.6).
        """
        return parse_biography(self.get_text(profile_url))
