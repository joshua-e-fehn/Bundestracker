# Vote-record gap: published 630, attributed 624 (ENG-309)

Measured 2026-12-04, read-only, against production (`whimsical-bandicoot-307`)
and the official sheets on bundestag.de.

## The symptom

Ballot 21/113/1 (2026-11-27, *Haushaltsgesetz 2027*, voteSheet
`kn747ebq8cphpxs70zm8zbz72h8k2cbj`) publishes 630 rows (316 yes, 260 no, 54
absent). Convex holds 624 vote records (312 yes, 258 no, 54 absent). The vote
page showed "veröffentlicht: 630 · gezählt: 624".

## The six missing rows

Parsed from the official XLSX (`20261127_1_xls.xlsx`) with `parse_sheet` and
diffed against `votes:getVoteSheetById`:

| Printed on the sheet | Fraktion | Vote | In the Stammdaten dump? |
| --- | --- | --- | --- |
| Michael Breilmann | CDU/CSU | yes | yes, **WP20 mandate only** (`11005032`) |
| Katrin Zschau | SPD | yes | yes, **WP20 mandate only** (`11005268`) |
| Stefan Glaser | CDU/CSU | yes | no |
| Christoph Naser | CDU/CSU | yes | no |
| Dr. Felix Winter | BÜ90/GR | no | no |
| Jan Krampe | Die Linke | no | no |

None of them is a name-matching bug. There are no umlaut, title or particle
variants among them: every one of the six names is printed plainly, and the
`NameIndex` handles all three kinds of variant already. The cause is the
roster.

## Root cause: the Stammdaten snapshot is seven months old

`MdB-Stammdaten.zip` still carries `<VERSION>1777449783`, which is
2026-04-29 (the ZIP entry's own timestamp agrees). It was re-downloaded on
2026-12-04 and is unchanged. Every member who took up a seat, or whose WP21
mandate was recorded, after that date is missing from the roster. There are
two failure classes, and only one of them was visible.

1. **Not in the dump at all** (Glaser, Naser, Winter, Krampe). These rows
   were quarantined correctly as `unmatched`. The pipeline state's quarantine
   holds all four, first seen at sittings 90, 90, 111 and 102.
2. **In the dump, but without a WP21 mandate** (Breilmann, Zschau). This is
   the silent one. `NameIndex.resolve` falls back to the unscoped index and
   returns a `stale` match, and `MPResolver.resolve_printed_name` resolved it
   to `bt-…` anyway. The row was posted, and `upsertVoteRecords`
   (`webapp/convex/votes.ts`) **skips** a record whose `findMandate` finds no
   `(internalId, 21)` row. It does not throw. So the vote was neither stored
   nor quarantined, no log line said so, and no later sync could recover it.

There was also a second, latent defect. The quarantine's documented promise
is that an entry is "retried on a later sync". But the rows behind a
`vote-sheet` entry sit in ballots that are already ingested, and the
incremental vote walk stops at the first stored ballot. So even when the dump
catches up, no past ballot would ever be re-posted.

## How widespread

All 96 WP21 ballots in production were compared, published total against
stored records:

| Gap | Ballots | First seen | Members |
| --- | --- | --- | --- |
| 0 | 52 | up to 2026-05-22 | (no gap) |
| 3 | 16 | 2026-06-11 → 2026-07-10 | Breilmann, Glaser, Naser |
| 5 | 26 | 2026-09-24 → 2026-11-13 | the above + Zschau, Krampe |
| 6 | 2 | 2026-11-25 → 2026-11-27 | the above + Winter |

Three of these were confirmed row by row against the official XLSX (21/83/1,
21/102/2 and 21/111/1, fetched one at a time). 44 of 96 ballots are affected.
Each affected member's profile is missing every vote since they joined.

## What changed

- `MPResolver.resolve_printed_name` resolves only to members **on this
  period's roster**. A stale match is now quarantined with reason
  `no-mandate`, and the Stammdaten id it will resolve to is kept in
  `candidates`. `clear_resolved` therefore keeps it until the dump records
  the mandate.
- When the roster stage clears any `vote-sheet` quarantine entry, **or reads
  a Stammdaten `<VERSION>` different from the stored one**, it records a
  re-walk as owed in the pipeline state (`SyncState.vote_rewalk_periods`).
  The votes stage then walks every ballot of the period rather than stopping
  at the first stored one. That is the only way the dropped rows reach Convex.
  The new-dump trigger matters because Breilmann's and Zschau's existing gaps
  came from stale resolves that were never quarantined, so no quarantine
  entry would ever recover to signal them.
- The debt is persisted, not a run-local flag, and is cleared only after a
  walk reaches the end of the listing with no failed sheet download. The
  state is saved whatever the votes stage did, so a flag would have been
  spent by a votes stage that failed (a WAF block on the listing), a run
  killed by the timeout, or `backfill-vote-vorgang`, which loads the roster
  but never walks ballots.
- Cost of a re-walk: it also disables the stored-URL skip, so every WP21
  ballot (~96 XLSX sheets, one at a time) is downloaded again. That fits well
  inside the sync's 6h timeout and happens only when the dump changes or a
  name recovers.
- The votes stage now reports the rows it did not post, giving the count and
  each member's name and reason (`… vote rows resolve to no WP21 mandate and
  were quarantined, not posted`).
- The vote page's discrepancy notice says what the common case actually is
  when the stored list is *short*. The official totals are correct; only the
  per-member list is incomplete, usually because of successors the
  Bundestag's master data does not list yet. The notice is bilingual DE/EN.

## What is not code-fixable

The six members cannot be attributed until the Bundestag publishes a newer
`MdB-Stammdaten.zip`. The roster is deliberately built from that file alone
(§6.1), and the vote mutations refuse a member who is not on it. Once a newer
dump appears, the next daily `pipeline sync` clears the quarantine and
re-walks the period automatically, retrying on later syncs until one walk
completes. No manual backfill is needed in the normal case. To check
whether it has happened, run `python -m bundestrack.cli status` (quarantine
count) or compare `<VERSION>` against `1777449783`.

Manual fallback, if the rows still do not appear after a newer dump has been
read: `python -m bundestrack.cli backfill --wp 21` walks every ballot of the
period without any early stop (and every other stream too, so it takes
hours).
