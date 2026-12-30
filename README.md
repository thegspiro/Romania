# Dissertation Research Platform

A self-hosted research and publication platform for a PhD dissertation.

It holds the material a dissertation is built from — bibliographic sources,
archival artifacts, essays, and the people, places, organizations and events
they concern — and lets each item be **public or private individually**.
Everything is cross-referenced, and every source carries a citation formatted
to the **Chicago Manual of Style** (notes and bibliography).

The site shows the work as **pieces of a whole**: each essay is its own page,
and behind them is an outline that knows how to recompile those pieces into a
single document — PDF, DOCX, HTML or LaTeX — with the footnotes and
bibliography rendered by the same Chicago style the web pages use.

Designed for one researcher, on their own hardware, with the public side
exposed to the internet.

---

## Status

What is built and working:

| Area                                                                             | State                                                                                                                         |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Schema for all entity types                                                      | Complete (sources, artifacts, essays, people, organizations, places, events, relationships, citations, tags, files)           |
| **Sources** — admin CRUD, publish/unpublish, public pages                        | Complete (a source can hold the scan or PDF of the work itself, and a released government record's identifiers)               |
| **Essays** — Markdown editor, reference picker, server-rendered preview          | Complete                                                                                                                      |
| **Share links** — one chapter to a supervisor, with anchored comments            | Complete (expiring, revocable, one essay each)                                                                                |
| **Revision history** — every save recorded, compared and restorable              | Complete (append-only; restoring writes a new revision)                                                                       |
| **Autosave** — typing kept as a private working copy, conflicts shown            | Complete (one working copy per essay; nothing unsaved is ever published)                                                      |
| **Writing page** — formatted text, numbered footnotes, Focus view                | Complete (CodeMirror, served from this origin; the plain Markdown box remains)                                                |
| **Marks** — Source needed, Come back and Re-edit, with private notes             | Complete                                                                                                                      |
| **Word import** — a draft cut into sections, reviewed before anything is created | Complete (.docx)                                                                                                              |
| **Sources beside the text** — cited, related and named, while writing            | Complete (each suggestion says why; private to the administrator)                                                             |
| **People, organizations, places, events** — admin CRUD and public pages          | Complete                                                                                                                      |
| **Artifacts** — catalogue records, file upload, access-controlled serving        | Complete (with a transcription, which is prose and links like any other)                                                      |
| **Inline references and backlinks** — "everywhere this person is named"          | Complete (a backlink lands on the paragraph that named the subject)                                                           |
| **Timeline** — chronology page, per-subject chronologies, blocks in prose        | Complete (optional times; a contested event placed by "after X, before Y")                                                    |
| **Manuscripts** — nested outline, prev/next navigation, reusable sections        | Complete                                                                                                                      |
| **Compilation** — Pandoc to PDF, DOCX, HTML, LaTeX, per audience                 | Complete (reading, editing and committee copies, one chapter or the whole, front and back matter with a switch for each part) |
| **Relationship graph** — typed edges plus mentions, Cytoscape                    | Complete                                                                                                                      |
| **Roles and positions** — offices and periods on an edge, network by year        | Complete                                                                                                                      |
| Chicago citation rendering                                                       | Complete (CMOS 17th ed., notes and bibliography)                                                                              |
| Authentication — password + passkey, recovery codes                              | Complete                                                                                                                      |
| Public/private enforcement                                                       | Complete and tested                                                                                                           |
| Background worker — derivatives, bibliography import, geocoding, backups         | Complete                                                                                                                      |
| **Zotero sync** — pull a library in and keep it in step                          | Complete (incremental; deletions are flagged, never obeyed)                                                                   |
| Deployment — Docker, Compose, migrations, CLI                                    | Complete                                                                                                                      |
| **Corpus export** — Markdown, CSL-JSON, and a rehearsed restore                  | Complete                                                                                                                      |
| **Corpus-wide search** — every kind at once, with snippets                       | Complete (admin-only; a query, not an index; quoted phrases and near-miss fallback)                                           |
| **Maps** — places, with queued geocoding                                         | Complete (no basemap unless a tile host is configured)                                                                        |
| **Public downloads of compiled documents**                                       | Complete (published one build at a time; re-checked on every request)                                                         |
| **S3 storage backend** — a local directory or an object store                    | Complete (local by default; `admin storage migrate` moves an existing corpus)                                                 |

Each of those is a separate change set on top of this one. The architecture
below is what makes them additive rather than rewrites.

---

## Architecture

One Docker image, three roles:

```
  ┌──────────┐        ┌──────────┐
  │   web    │        │  worker  │        Node 22 + TypeScript (web)
  │ Fastify  │        │ Python   │        Python 3.11 (worker)
  └────┬─────┘        └────┬─────┘        Same image, different entrypoint
       │                   │
       └────────┬──────────┘
                │
          ┌─────▼─────┐
          │  MySQL 8  │  utf8mb4_0900_ai_ci
          └───────────┘
```

- **web** — Fastify serving server-rendered HTML (Nunjucks). No client-side
  framework; the only JavaScript is the passkey ceremony, the essay editor's
  reference picker, and the network graph. All three are vanilla, vendored
  locally, and loaded with a CSP nonce.
- **worker** — polls a job table in MySQL. There is no Redis: one fewer
  service to run, and a job commits in the same transaction as the data that
  caused it.
- **db** — MySQL 8. Portable to AWS RDS unchanged.

### The content model

Everything publishable is a row in `content_item`, which owns the fields that
must behave identically for all of them — slug, title, language, visibility,
indexing policy. Kind-specific fields live in a detail table keyed 1:1 on it.

```
content_item (kind, slug, title, visibility, …)
  ├── source_detail      (csl_json, archive, call_number, …)
  ├── artifact_detail    (file, provenance, repository, …)
  ├── essay_detail       (body_markdown, status, …)
  ├── agent_detail       (people and organizations)
  ├── place_detail       (latitude, longitude, historical names)
  ├── event_detail       (dates, place)
  └── manuscript_detail  (title page, abstract, numbering)
```

Cross-referencing, the public/private rule, tagging, search and the
relationship graph are therefore implemented **once**. Adding an entity type
is a new detail table plus templates — never a rewrite of those mechanisms.

### References, and what they make possible

While writing, a sidebar picker inserts a reference at the cursor. The text it
writes is readable and stays meaningful in any other Markdown editor:

```
[[person:ion-antonescu|Antonescu]]     a mention  → link on the web, plain text in print
[[place:iasi]]                         a mention  → display defaults to the target's title
[[cite:hooligan-year|45-47]]           a citation → footnote on the web and in print
^[See also [[cite:hooligan-year|9]].]  a note     → footnote in your own words
```

Citations and written notes share one numbering. The first citation of a work
gives the full Chicago note and later ones the short form, on the page and in
the compiled document alike.

A chronology can be embedded the same way, as a fenced block. It is resolved
for the reader asking, so it can never list an event they could not already
open a page at a time:

````
```timeline
about: person:ion-antonescu, place:iasi
from: 1940
to: 1944
```
````

Each event is listed with one footnote holding the citations and notes written in
its own account, so a chronology says where its facts come from.

References are keyed to the **slug**, not to a database id, so they survive a
title being corrected and remain readable outside the application.

Every save rebuilds the `mention` and `citation` rows from the prose, in the
same transaction as the text itself. Nothing else writes them. That is what
makes **"everywhere this person is mentioned"** trustworthy: the listing is
derived from the writing and cannot drift from it, and a reference removed
from an essay disappears from the subject's page immediately.

Each person, organization, place and event page therefore shows its own
fields, everywhere it is mentioned (with the surrounding sentence as context),
its typed relationships, and a network graph of connections within two hops.

The graph also draws the sources cited in those entries. Each kind has its own
shape and colour and can be switched off; pieces of writing start switched off,
because they name nearly everything. Selecting an item shows how it is
connected, the sentence that names it, the sources and pages cited there, and
the writing that uses it.

A chapter or essay has a graph too: who and what it names, how they are
connected to each other, and the sources it cites. The editor links to it.

### Revision history

Prose is the only thing in this application that exists nowhere else. A source
can be re-imported from Zotero and an artifact re-read from its file; a
paragraph overwritten by accident is simply gone. So every save that changes an
essay's title, body or status appends a snapshot, in the **same transaction** as
the change — a history written separately could record text that was never
committed.

The history is on the editor, under **History**. Each revision compares against
the one before it, line by line, with unchanged runs collapsed and the number of
skipped lines shown rather than quietly closed up.

A revision records the state **after** a save, so the newest revision is always
the current text. That is what makes "restore revision 7" mean exactly what it
looks like.

**Restoring writes a new revision** rather than rewinding to an old one, so the
mistake and its correction both survive, and nothing in the history is ever
edited or deleted. Because a restore is an ordinary save, `rebuildReferences`
runs over the restored prose like any other — the mention and citation listings
follow the text back.

> **Visibility is not restored.** Whether a piece of research is published is a
> decision about now, never a property of old text. Restoring prose written
> while an essay was public leaves the essay exactly as private as it is.

Saving an unchanged form records nothing, so the list holds real edits rather
than every time the button was pressed.

### The writing page

The essay editor shows the text the way it will read: headings as headings,
linked names underlined, and every citation or note as its raised number, with
the notes at the foot of the page as they will print. Click a number to go to
its note, and **Edit** there to change the page. **Focus** hides everything but
the page (Esc brings it back), and **Plain text** is the Markdown box, which is
also what you get if the page's script does not load.

**Mark** leaves a mark after the words you are on:

| Mark          | What others see                                          |
| ------------- | -------------------------------------------------------- |
| Source needed | “[source needed]”, on the page, for a reviewer, in print |
| Come back     | Nothing                                                  |
| Re-edit       | Nothing                                                  |

**Editing** view spells the marks out and lists them beside the text. Each can
hold a private note, and **Choose a source** turns a Source needed mark into
its footnote. **To finish** in the menu lists every mark in every text. A
compiled document that prints “[source needed]” can be downloaded by you but
not published; give those places their sources and compile again.

In the text a mark is a code such as `[[source-needed:k7f2m9qd]]`. The letters
tie it to its note, so moving the code moves the note.

What is stored is Markdown either way, so nothing written here depends on this
editor. Delete next to a linked name and the link goes while the wording stays.

### Tracking your argument

Select a sentence, or put the cursor after one, and press **Claim**. The panel
beside the text then shows “1 claim in this section”. Open it to:

- add the sources that agree, partly agree or disagree, with pages and a note
  on what each says. You say where a source stands; it is never guessed;
- press **Cite** beside one to put its footnote at the claim;
- **Reword** the claim, which leaves the sentence in the text alone.

To make the same claim in another chapter, press **Claim** there and search for
it, so its sources are recorded once. **Arguments** in the menu lists every
claim in reading order, with how many sources are on each side and what is left
to do. Each source's page lists the claims it is recorded on.

Deleting the sentence keeps the claim, listed as no longer in the text. Claims
are private: they are in no page, share link, search result, public export or
compiled document, including the editing copy. A full private export has them in
`essays/claims.json`.

### Quoting from the text of a source

A source can carry its own text, page by page. **Texts of sources**, on the
Sources page, takes HTML files whose printed pages are marked
(`<section class="page">`): the worker reads each one, and you say which source
it belongs to, or let it become a new private one after checking its details.
Pictures are left out. For a cable or a memo, open the source and paste its
text a page at a time.

While you write, **Find a passage to quote** searches those texts beside your
section. Select words on a page and press **Quote**: the exact words go in at
the cursor with their footnote. Short passages run on in your sentence, with the
marks inside them made single; a hundred words or more, or more than one
paragraph, stand as a block. Where no page number is printed, the app says so
and the footnote has none. Related sources also lists a source whose text names
somebody in your section.

The text is only ever shown to you, even where the source is public. It is in
your private export, under `sources/texts/`, and never in a public one.

### Bringing in a Word document

**Bring in a Word document**, on the Essays and Manuscripts pages, takes a
`.docx` and cuts it into one piece per chapter and numbered section (1.1, 1.2).
You review the pieces first. Nothing is created until you confirm, and
everything created is private.

On the review page you can change each piece's title, order and place in the
outline, add it to the piece before it, keep it outside the dissertation, or
leave it out. Two lists need your eye:

- **Quotations with no citation.** A ticked one gets a Source needed mark. Long
  ones start ticked. Indented passages without quotation marks are listed too,
  unticked, because Word does not say whether they are quotations.
- **Notes in square brackets.** A ticked one becomes a Come back mark, with its
  words as the private note. They start ticked, except between quotations in a
  paragraph with „low marks“, where one may be part of the quotation.

Word footnotes become notes in your own words, unchanged. A length in a heading,
such as "(5,000–6,000 words)", becomes the section's target in the outline. The
page compares the words in the document with the words in the pieces. Pictures
and comments are not brought in, and tracked changes come in as if accepted.

### Sources beside the text

The essay editor shows what belongs with the section being written, worked out
from the text as it stands, saved or not:

- **Cited in this section**, with the pages used and how many other pieces cite
  the same work. **Cite** adds another footnote and asks for the page.
- **Related sources** that the section does not cite, each saying why it is
  there: you kept it with this chapter, you linked it to somebody or somewhere
  the section names, or another piece that names them cites it. **Not
  relevant** hides one from this chapter only, and can be undone.
- **People, places and events** the section names, and names in the text that
  match a record but are not linked. Nothing is linked until you press **Link**.

Each list shows a few entries and a **Show all**, and can be folded away. Link a
source to a person, organization, place or event from either one's admin page.
These links are private working notes: no public page and no public export
carries them.

### Autosave and two windows

While an essay is open, its title and body are sent to the server a second or
two after typing pauses. They are kept as a **working copy**, which is not the
essay: no reader, search result, mention or footnote is ever built from it.
**Save version** is what changes the essay, and it is also what adds to the
history. If the browser closes first, the editor opens on the working copy and
offers to discard it.

Saving also checks what the window was looking at. If the essay was saved
somewhere else in the meantime, or another window holds typing that was never
saved, both texts are shown and nothing is replaced until you choose.

### Roles, positions and periods

A relationship may say more than that two people were connected. It can carry
the **office it was held in** and the **period it held for**:

```
Ion Antonescu  --[ Held office in ]-->  Council of Ministers
                 President of the Council of Ministers, 1940-1944
```

Both live on the edge rather than on either endpoint, because an office is a
property of the connection: the same person may hold several posts at one
institution in succession, and the same post passes between people. Each is
its own edge, so a career reads as a sequence rather than as one flattened
line, and the drawing labels each edge with the role rather than the bare
predicate.

Dates carry a **precision**, the same contract `event_detail` uses: a date
stored as `1944-01-01` with year precision reads as "1944", never as
"1 January 1944". Nothing renders more exactness than was claimed. The forms
read it from what is typed: "1980s", "1944", "December 1989" or "22 December
1989", and "c. 1943" for an event.

Because the edges are dated, the network can be asked what it looked like at a
moment. `?year=1941` on an entity page draws only the relationships whose
period covers that year. A relationship with **no dates recorded is always
drawn** — an unknown period is not an absent one, and hiding undated edges
would quietly empty a half-recorded corpus. The year narrows the walk on top
of the visibility rule and never in place of it: no year makes a private node
reachable.

### From pieces to a single document

A manuscript is an ordered outline of existing essays with a depth column —
a document outline, not a tree of new content. One essay may appear in several
manuscripts, which is what makes a chapter reusable as a journal article, but
at most once within any one of them.

The outline page is where the whole is worked on. Moving a piece takes its
sections with it, by dragging or with the arrows. Each piece shows its status,
its open marks, and its words against the target you gave it, counting its
sections. Essays that are not placed are listed beside it. **Name this version
of the whole manuscript** puts a name such as "sent to committee" on the last
saved version of every piece, and each piece's history lists its named versions
first. Naming changes no text.

Compilation splits along the same seam as everything else:

```
web (TypeScript)                            worker (Python)
  walk the outline, viewer-filtered
  demote headings by depth
  [[cite:x|45]]  → [@x, 45]
  [[person:x|N]] → N, or a cross-reference
  write document.md + references.json  ──►  pandoc --citeproc --csl=…
  insert manuscript_build (pending)         --pdf-engine=tectonic
  enqueue the job                           store the output, mark it succeeded
```

The worker makes **no visibility decisions** and does no reference parsing.
The rule stays in the one place that is auditable, and there is no second
cross-language copy of the parser to fall out of step.

A compiled file is one object containing many sections, so it is the single
place where one mistake would leak everything at once. `manuscript_build`
records the `audience` it was assembled for — `admin` or `public` — and a
public build is assembled with an **anonymous viewer**, so it can only contain
what an anonymous reader could already read one page at a time.

Compiling still makes nothing downloadable. An administrator **publishes** one
build, deliberately, and only a succeeded `public` build of a published
manuscript can be published at all. Each build also records which items were
assembled into it, and the public download route re-checks every one of them on
**every request**: unpublish a chapter and the download stops answering, with
no trace that it was ever there. An `admin` build can never be published, and
every refusal is a 404 rather than a 403.

### Transcriptions

An artifact can carry the text of the document it photographs. A photograph is
otherwise unsearchable, unquotable and uncitable by page; the transcription is
what makes it reachable by the rest of the application.

It is **prose**, in the same sense an essay body is. A reference written inside
it — `[[person:ion-antonescu|Antonescu]]` — is projected into `mention` by
`rebuildReferences` in the same transaction as the save, so a photographed
order naming somebody appears on that person's page with the surrounding
sentence as context. It inherits the renderer's rule too: a reference to
something the reader may not see comes back as escaped display text, with no
href and no slug.

The `LIKE` search matches against it, so typing out a report is what lets you
find it again in year four by a phrase you remember.

`transcription_language` is separate from the record's language on purpose. A
German order held in a Romanian archive has a Romanian catalogue entry and a
German text, and the page has to say which is which for a screen reader.

### A source can hold its own file

`source_detail` carries a nullable `file_object_id`, so the scan or PDF of a
work lives on the source that cites it. Before this, a scanned article had to
be catalogued twice — once as a source, because that is what a footnote cites,
and once as an artifact, because that is what could hold the bytes — with
nothing linking the halves.

Upload it from the source editor. Same pipeline as an artifact: the type is
read from the file's contents rather than its name, EXIF is stripped, and
derivatives are generated by the worker.

Bytes are served only through `/files/:id/:variant`, which re-resolves the
owning item and its visibility **on every request** — so a URL handed out
while a source was public stops working the moment it is unpublished.

> Storage is content-addressed: uploading identical bytes reuses one
> `file_object`, so a file can be owned by an artifact _and_ a source at once.
> The rule is **servable if any owning item is visible**. The bytes are one
> object; there is no coherent way for them to be public and private
> simultaneously. Unlinking a file leaves the file itself alone, because
> something else may still own it.

### Released government records

A declassified State Department cable or CIA report is a source like any
other: one item, holding its PDF, cited with `[[cite:slug]]`. It has its own
entry in the source editor's list of types, **Released government record**,
which opens a section for the identifiers it is found again by: originating agency, document type, from and to, original
classification, cable number, CREST document number, FOIA case number, FRUS
volume and document, NARA record group, entry, box and folder, declassification
and release dates, and the collection the released copy came from.

- Every one of those fields is searchable, from `/admin/sources` and from
  corpus search, so a pasted `CIA-RDP…` or FOIA case number finds the document.
  The admin listing filters by agency, classification and release collection.
- The record lives in its own table, `source_government_record`, which the
  Zotero sync never writes. A sync cannot erase a CREST number typed here.
- The citation still comes from the CSL record and the vendored Chicago style.
  Document type, cable number (or CREST number) and NARA location fill the CSL
  variables Chicago prints (`genre`, `number`, `archive_location`) **only where
  those are blank**, at render time, so a footnote shaped by hand or by Zotero
  is unchanged. A blank `archive` is filled with the National Archives and
  Records Administration when the NARA location was filled -- Chicago prints
  the two as one place -- and with the release collection otherwise.
- FRUS documents are chapters of published volumes and are cited through the
  ordinary fields: choose **Book chapter**, and **Show all fields** for the
  FRUS volume and document number. A chapter in a volume, or an article in a journal, takes no
  number from the original record, and no document type where the style would
  print it as "Telegram to _Foreign Relations…_".
- The export writes the record into `sources/provenance.json` and the filled
  citation into `sources/references.json`.

### Zotero

Zotero stays the bibliography of record. Set `ZOTERO_LIBRARY_ID` and
`ZOTERO_API_KEY` and `/admin/sources` grows a **Sync from Zotero** button; the
worker pulls the library in and keeps it in step. Nothing is ever pushed back,
and the key needs read access only.

Sync is incremental. Each run stores the library version it reached and asks
Zotero only for what changed since, so a routine sync is one request. **Full
resync** starts again from zero — useful after editing many records at once, or
after rolling the schema back.

What each side owns is fixed, and is the whole reason the sync is safe to run
repeatedly:

| Zotero owns                            | This side owns                                             |
| -------------------------------------- | ---------------------------------------------------------- |
| The bibliographic record (`csl_json`)  | `visibility` — imports are private, always                 |
| Title, container, year, URL, DOI, ISBN | The slug, and therefore every `[[cite:…]]` already written |
| Item type                              | Archive, archive location, call number, accessed date      |
|                                        | Summary and notes                                          |

The archival fields are the subtle half. They live in `csl_json` as well as in
their own columns, and Chicago renders them from the JSON — so a sync that took
Zotero's record wholesale would strip a fond and dosar reference out of every
footnote while the column beside it still held the value. A field already
recorded here always wins; one Zotero supplies and this side lacks is taken.

**The first sync adopts what is already here** rather than duplicating it. An
unlinked source is matched on DOI, then on ISBN, then on an exact title and
year — and anything that matches more than one candidate is imported as new and
named in the job log, because a wrong link would silently overwrite a record on
every future sync.

**A deletion in Zotero is reported, not obeyed.** The link is flagged and the
source is listed with a _Deleted in Zotero_ badge. It may already be cited, and
removing it would leave a dangling reference in finished prose, so the decision
stays with the operator.

The worker needs outbound HTTPS to `api.zotero.org`. If it has none, the job
fails with the reason on its row and nothing is half-applied.

### Citations

Sources are stored as **CSL-JSON**, the interchange format Zotero, Pandoc and
citeproc all speak. Chicago output is produced by citeproc against a vendored
CSL style; this project writes no citation formatting of its own, because
Chicago's edge cases are where citation bugs live.

The same data is what Pandoc needs to produce PDF, DOCX, HTML or LaTeX, with
no conversion step in between — the web page and the compiled document render
the same CSL-JSON against the same style file.

One Markdown-plus-CSL-JSON source feeds all four outputs. PDF goes through
XeLaTeX (Tectonic), which fetches only the TeX packages a document actually
uses. LaTeX is offered as an output, not as an intermediate: LaTeX → Word is
lossy for exactly the things a dissertation depends on — footnotes, citations,
floats, tracked changes — so DOCX is produced from the same source directly.

---

### Sending a chapter to a supervisor

Humanities supervision runs on a draft and a reply. Without a way to do that
here, the real draft leaves for Word and this becomes the place a stale copy
lives — so the editor can issue a **share link**: one URL that lets one person
read one unpublished chapter without signing in.

This is the single deliberate exception to the rule the rest of the application
enforces, so it is kept narrow on purpose:

- **One essay per link.** Not a manuscript, not a set. A leaked URL exposes one
  chapter.
- **The link widens exactly one item.** A person, a source or another essay
  that the chapter names stays withheld from the holder exactly as it would
  from any visitor — the reviewer is a `Viewer` like any other, and
  `visibilityFilter` decides what they see.
- **Expiry is mandatory**, between 1 and 180 days, and **revocation takes
  effect on the next request** rather than at the deadline.
- **The token is shown once.** Only `sha256(token)` is stored, the same
  contract as a session token and a recovery code, so a dump of the table lets
  nobody read anything.
- **Unknown, expired and revoked links all answer 404**, identically.
  Distinguishing them would say whether a chapter exists behind a guess.
- Responses are `no-store`, `noindex`, and `Referrer-Policy: no-referrer` —
  the credential is in the URL, so it must not be handed to anything the page
  links to. `/review/` is disallowed in `robots.txt` even when indexing is on.

The reviewer comments by paragraph number, anchored to the same `#pN` numbering
backlinks use, so a comment lands beside the paragraph it was about and editing
elsewhere does not move it. Comments appear on the editor, can be marked dealt
with, and **survive revocation of the link that carried them** — the feedback
is worth more than the link.

> Treat a share link like a password. Anyone holding it can read the chapter
> until it expires or you revoke it.

## Security

The public side is on the internet, so these are properties of the whole
application, not of the admin area:

**Authentication.** Argon2id password (parameters configurable, upgraded on
login when policy is raised), then a **WebAuthn passkey** as a mandatory
second factor. A session that has passed only the password can read nothing
private. The session id is rotated when the second factor succeeds.

**Passkeys work with any authenticator** — Bitwarden, 1Password, iCloud
Keychain, Google Password Manager, or a hardware key. This is deliberate:
`authenticatorAttachment` is left unset and attestation is not requested,
which is what keeps cross-platform credential managers visible in the
browser's prompt.

> If your password lives in the same vault as your passkey, the two are not
> independent factors — compromise of the vault gets both. Register at least
> one passkey outside that vault (your phone, or a hardware key).

**Recovery.** Ten single-use recovery codes, 100 bits of entropy each, shown
once. Plus a CLI inside the container that can reset the password and list or
revoke passkeys — a path that requires shell access, which the network cannot
provide.

**The public/private rule.** One chokepoint (`src/content/visibility.ts`)
decides what a viewer may see, and three invariants are enforced and tested:

1. A private item returns **404, not 403**, to an anonymous visitor. A 403
   would confirm that something exists at that slug — for unpublished research
   about named people, that confirmation is itself the disclosure.
2. A public page referencing a private item shows it as plain text, never a
   link, and never leaks its title or slug.
3. File bytes are served only through a route that re-checks the owning item's
   visibility on every request.

That rule reaches everything derived from content, not just pages:

- A private essay that mentions a public person does not appear on that
  person's page — not its title, not its slug, not a sentence quoted from it.
- A manuscript's public contents list omits private sections **entirely**,
  with no gap or "section withheld" placeholder, and prev/next numbering is
  computed over the filtered list so a reader never sees a skipped step.
- The network graph never traverses _through_ a private node, so the shape of
  the drawing cannot betray one sitting between two public ones.
- A citation to a source the viewer may not see is withheld rather than
  rendered, in the browser and in a compiled document alike.

**Storage backends.** File bytes live either under a directory (`local`, the
default) or in an S3-compatible object store (`s3`). Storage keys are identical
either way, so the database, every URL and the reference syntax do not change —
switching is `STORAGE_BACKEND` plus `admin storage migrate`, never a schema
change. There are deliberately **no presigned URLs**: bytes stream through the
application so the visibility check happens on every request, which a URL handed
to a browser cannot promise.

**Rate limiting.** Anonymous traffic is capped per address —
`RATE_LIMIT_MAX` requests per `RATE_LIMIT_WINDOW_SECONDS`, 300 a minute by
default. It is registered globally rather than on the routes that need it
most, so a route added later is covered without anyone remembering to. A
signed-in administrator is exempt (an attacker cannot hold an admin session,
and sign-in has its own throttle), and so is the container healthcheck —
throttling that would restart the service and turn a busy afternoon into an
outage.

> The limit keys on the client address, and **which address that is depends on
> `TRUST_PROXY`**. With it false, the address is the socket's — so behind a
> reverse proxy every visitor counts into the same bucket. Set
> `TRUST_PROXY=true` whenever something terminates TLS in front of this, and
> leave it false when the application is exposed directly, or clients can
> spoof their own address and defeat the login throttle. The startup log says
> which of the two is in use.

**Everything else.** Strict CSP with per-response nonces and no
`unsafe-inline`; CSRF tokens on every state-changing request; HttpOnly,
Secure, SameSite=Lax cookies with the `__Host-` prefix; login rate limiting
and lockout; all SQL through bound parameters; uploads typed by magic bytes
and stripped of EXIF; an audit trail that outlives the rows it describes.

**The containers are hardened as well**, because an application-level rule only
holds for as long as the application is the only thing running:

- All three drop **every Linux capability**, and run with
  `no-new-privileges`. `web` and `worker` are already an unprivileged uid, so
  dropping the bounding set closes the path that remained: a setuid binary
  arriving through some future dependency cannot regain what is no longer
  there. `db` cannot drop everything — that image starts as root and lowers
  itself to the mysql user — so it keeps exactly four, `CHOWN`,
  `DAC_OVERRIDE`, `SETGID` and `SETUID`, each one established by removing it
  and watching the container fail rather than by reasoning about it.
- All three run on a **read-only root filesystem**. What stays writable is
  only what has to be: the files and backups volumes, the MySQL data directory
  and its socket directory, a `tmpfs` for `/tmp`, and the worker's Tectonic
  package cache. "Nothing here should be writing to the image" stops being
  something review has to notice and becomes something the kernel refuses.
- The web port is published on **`127.0.0.1` only**, so nothing reaches the
  application except through your reverse proxy. On `0.0.0.0` it would also be
  reachable over plain HTTP, where the session cookie is readable in transit.

None of the three is checked by reading the compose file. CI brings the real
stack up and asserts them on the running containers — the capability sets, a
write to each path that has to stay writable and one to a path that must not
be, and a request to the published port from an address that is not loopback.
So a capability trimmed too far, a writable path that quietly closed, or a
lost `127.0.0.1:` prefix fails a pull request rather than a deployment.

**Search engines are blocked by default.** `robots.txt` disallows everything
and every response carries `X-Robots-Tag: noindex`. Research that has been
crawled, cached and archived cannot be un-crawled, so the default is the
recoverable one. Set `ALLOW_SEARCH_INDEXING=true` when you are ready.

---

## Installation

Full instructions live in [`docs/`](docs/):

| Page                                           | For                                                      |
| ---------------------------------------------- | -------------------------------------------------------- |
| [`docs/installation.md`](docs/installation.md) | Installing on any Docker host, and on a managed database |
| [`docs/unraid.md`](docs/unraid.md)             | Unraid: paths, share ownership, Compose Manager          |
| [`docs/updating.md`](docs/updating.md)         | Updating, rolling back, restoring from a backup          |

The shape of it, so you know what you are in for:

```sh
git clone https://github.com/thegspiro/romania.git && cd romania
cp .env.example .env                      # then edit it
docker compose up -d                      # pulls; migrations apply on start
docker compose run --rm web preflight     # check the install
docker compose exec web /app/scripts/entrypoint.sh admin create-admin
```

You also need a **reverse proxy terminating TLS** and a domain name. HTTPS is
not optional: WebAuthn refuses to run outside a secure context, so passkeys
will not work over plain HTTP on any host but `localhost`.

**Do not edit `docker-compose.yml` to point at your own storage.** Putting the
data on real host directories instead of Docker volumes is what
`docker-compose.unraid.yml` is for, applied alongside the base file rather than
replacing it:

```sh
docker compose -f docker-compose.yml -f docker-compose.unraid.yml up -d
```

Compose merges a service's volumes by target path, so each entry there replaces
the named volume at that path. Keeping it in a second file is what lets an
update pull a new `docker-compose.yml` without resolving a merge conflict in
the file that defines your deployment.
[`docs/unraid.md`](docs/unraid.md) has the paths, and the `COMPOSE_FILE` export
that saves repeating the `-f` pair.

> **The stack ships hardened, which constrains what you can bolt onto it.**
> Every container drops the Linux capabilities it does not need and runs on a
> read-only root filesystem, so a path you add is writable only if you add it
> as a volume or a `tmpfs`. Anything else fails with `EROFS` — which is the
> intent, but it reads as a broken install when you are not expecting it. The
> [Security](#security) section says what each container keeps and why.

> **The image is published to GHCR**, built for `linux/amd64` and
> `linux/arm64` by the same pipeline that runs the tests — so `docker compose
up -d` pulls rather than builds, and a first install no longer waits on a
> local build. You still clone: the compose files and `.env.example` live here.
> Add `--build` to build from source instead, which is what an Unraid host
> needing a different container uid does — see
> [`docs/unraid.md`](docs/unraid.md).

> **`WEBAUTHN_RP_ID` is effectively permanent.** Passkeys are bound to that
> domain. Changing it after registration invalidates every one of them. Decide
> on the final hostname before you register anything.

---

## Operating it

All commands run inside the container:

```sh
docker compose exec web /app/scripts/entrypoint.sh <command>
```

| Command                                    | Does                                       |
| ------------------------------------------ | ------------------------------------------ |
| `admin create-admin`                       | Create the administrator account           |
| `admin reset-password --username u`        | Set a new password and revoke all sessions |
| `admin list-passkeys --username u`         | List registered passkeys                   |
| `admin revoke-passkey --username u --id 3` | Remove one passkey                         |
| `admin recovery-codes --username u`        | Generate a fresh set of codes              |
| `admin sessions-revoke --username u`       | Sign out everywhere                        |
| `admin enqueue-backup [--keep n]`          | Queue a database and file backup           |
| `admin reproject`                          | Rebuild mention rows from the prose        |
| `preflight`                                | Report on the whole install and exit       |
| `migrate status`                           | Show which migrations are applied          |
| `migrate up`                               | Apply pending migrations                   |
| `migrate down --to 2`                      | Roll back to version 2                     |

### Withdrawing a published item

When you make an item private or change its title, the sentences that name it on
other pages are updated straight away. As a safety net, the web service also
rebuilds every such sentence once a night, after 03:00 by the container's clock
(UTC unless `TZ` is set), and within about an hour of starting. There is nothing to schedule. `admin reproject` does the same at once,
which is worth doing after restoring a backup.

### Checking a manuscript before it goes out

**Final check**, on the outline page, lists what is still open in the pieces and
parts that are switched on: the marks you left, references that lead nowhere,
cited sources with missing details, citations of a book or article without a
page, and parts or pieces that are switched on but empty.

It also compares every quotation with the text of the source its footnote cites,
where that source has one. It says when the words are on another page, or how far
they match before they differ. It compares words only, not punctuation, capitals
or accents, because Chicago changes some of those itself.

**The committee copy is made from this page**, as a PDF or a Word file with real
footnotes. It is not made while a place still says a source is needed. Come-back
and re-edit marks are left out of it. _What your university asks_ holds the line
spacing, margins, place of the page numbers and the parts it requires; the page
warns you when a required part is off or empty. Until you fill it in, a common
American format is used: double spaced, one-inch margins, page numbers at the
bottom. Front matter is numbered i, ii, iii and the chapters start at page 1.

**If your university gives you a Word template**, add it on the same page as a
`.docx` or `.dotx` file. The Word files made for you then take its styles,
margins, headers and footers, in place of the page settings. The template's own
text is not used, and a public Word file never follows it.

### Compiling a manuscript

From the outline page (`/admin/manuscripts/:id/outline`), choose a format and
an audience and press build. The web app assembles the document immediately
and queues the render; the worker picks it up on its next poll, so a PDF of a
long manuscript appears a little after the page returns rather than blocking
it. Builds are listed on the same page with their state, section count and
word count, and a download link once they succeed.

**A PDF comes in three versions.** The _reading copy_ is single spaced. The
_editing copy_ is for marking up by hand: double spaced, every line numbered,
a wide right margin, “Draft” and the date at the top, and every mark you left
in the text shown. It is only ever made for you. The _committee copy_ is made
from the final check, described above. Your notes on the marks are printed in
none of them. Any format can hold the whole document or one chapter with
the sections under it, and a chapter alone keeps its number.

**Front and back matter have switches.** The outline lists them: title page,
copyright, committee approval page, abstract, dedication, acknowledgments,
contents, lists of tables and figures, abbreviations, a note on translation,
the bibliography, a vita, and every appendix or other piece in the outline that
is not a chapter. The switches are the usual choice; _Change the parts for this
file only_ differs once and is recorded with the file. Turning a part off keeps
its text, and a part with nothing in it is not printed. You write them in the
manuscript's settings, with the same citations and references as a chapter, and
they are withheld from a public build the same way. An appendix can start from
your timeline, people or organizations as a private draft you then edit.

In a PDF the front matter is numbered in roman numerals and the first chapter
starts at page 1. A Word file asks to update its fields when you open it: say
yes, and the contents and lists fill in.

**Build for the audience you mean.** An `admin` build contains every section
you can see, private ones included. A `public` build is assembled as an
anonymous reader and contains only what is already published — which is the
one to send anybody. From this page both are downloadable only while signed
in. The filename says what it is of, which version, and the day, such as
`my-title-editing-copy-2027-03-01.pdf`, with `-public` in a public one.

**Publishing a download is a separate press.** Next to a succeeded `public`
build, _Publish_ makes it the file offered on the manuscript's own page at
`/manuscripts/<slug>/download`; _Withdraw_ takes it away again, from the next
request onwards. Only one build per manuscript is published at a time, so the
address stays the same when you publish a newer one.

The build has to be one this application knows the contents of, which means one
compiled after this feature existed — an older build cannot be re-checked, so
it cannot be published, and recompiling is the way forward. After that, every
download re-asks the question: if a chapter inside the document is unpublished
or deleted, the download 404s until you compile and publish again. That is
deliberate. The bytes were written once and cannot know what you withdrew
afterwards.

If a build fails, its row carries Pandoc's stderr; the usual causes are a
malformed YAML value on the manuscript's title-page fields and, for PDF, a TeX
package Tectonic could not fetch because the container has no outbound
network.

### Exporting the corpus

```sh
docker compose exec web /app/scripts/entrypoint.sh admin export --out /data/backups/export
```

Writes the whole corpus in formats that do not need this application:
prose as Markdown with YAML front matter, the bibliography as one CSL-JSON
array that Zotero imports and Pandoc reads with `--bibliography`, the archival
provenance CSL cannot carry as JSON beside it, and the artifact catalogue with
each file's SHA-256 and storage key so the files inside a `files-*.tar.gz`
can be matched back to the records describing them.

Reference syntax is left exactly as written — `[[cite:hooligan-year|45-47]]`
is readable as text and keyed to the slug in the front matter of the file it
names, so it can be rewritten mechanically for another tool or simply read.

> **A default export contains unpublished material.** It is assembled for an
> administrator, so it holds every item regardless of visibility. The
> directory is created `0700`. `--public` assembles it as an anonymous reader
> instead, which is the copy that is safe to hand to somebody. It needs a new
> or empty directory, so that nothing left from an earlier export goes out with it.

### Rehearsing a restore

A backup nobody has restored is a hypothesis. Once a year — or after any
change to the schema you would not want to discover during a recovery — run
the drill:

```sh
docker compose exec web /app/scripts/restore-rehearsal.sh
```

It takes a backup with the real backup handler, restores it into a scratch
database, exports the restored corpus, and checks the row counts against the
database it came from and that the bibliography parses as CSL-JSON. It reads
the live database and writes only to the scratch database, so it is safe to
run against the real thing — which is the point, since a rehearsal against an
empty schema proves much less.

The drill **creates and drops a scratch database**, which the application's own
user usually may not do — a well-configured deployment grants it rights on its
own schema and nothing else. Give the scratch database its own credentials:

```sh
REHEARSAL_DB_USER=root REHEARSAL_DB_PASSWORD=… \
  docker compose exec web /app/scripts/restore-rehearsal.sh
```

They default to `DB_USER`/`DB_PASSWORD`, and step 0 proves the account can
create and drop before anything else runs — so a missing privilege is a clear
message up front rather than an "Access denied" halfway through, after a backup
has already been written.

`--keep-output` leaves the export in place to look at. CI runs the same script
on every pull request against a seeded corpus, including Romanian diacritics,
because a character set mismatch anywhere along dump → restore → export
mangles them silently.

### Backups

Enqueue a backup job:

```sh
docker compose exec web /app/scripts/entrypoint.sh admin enqueue-backup
```

`--keep <n>` changes how many of each kind to retain (default 14, max 365);
`--no-files` backs up the database only. A second request while one is pending
or running is refused rather than stacked, so a cron entry that fires during a
long dump does not queue a duplicate.

The worker writes a compressed dump and a file archive to `BACKUP_ROOT` and
prunes to the newest of each. Point that at a share the host itself backs up —
a backup inside the container it protects is not a backup. To run it nightly,
put the command above in the host's crontab.

**With `STORAGE_BACKEND=s3` the file archive is not written**, and the job says
so rather than leaving you to find out during a restore: an object store is not
a directory to tar, and pulling a whole bucket through the worker on every run
would cost hours and egress. The dump still lands in `BACKUP_ROOT`. Protecting
the files is then the bucket's job — versioning, a lifecycle rule, or
replication — and [`docs/updating.md`](docs/updating.md#restoring-from-a-backup)
covers what that means when you come to restore.

> Earlier versions documented a raw `INSERT` run as the database's root user.
> That works, but it puts the root password in shell history and in the host's
> process list, every night. Use the command above instead.

### Updating

`git pull --ff-only origin main` then `docker compose pull && docker compose
up -d` — or `up -d --build` if you build locally. The database, files and
backups live in volumes the recreate reattaches, and migrations are additive,
so an update does not touch your data. Pull the compose files as well as the
image: a new revision may change what the stack expects of them.
[`docs/updating.md`](docs/updating.md) is the full runbook — what to back up
first, how to roll back, how to restore, and the three changes that are not
ordinary updates.

### Locked out?

1. **Lost your passkey** → sign in with your password and a recovery code, then
   register a new passkey and regenerate the codes.
2. **Lost the codes too** → `admin reset-password` from a shell on the host,
   then `admin revoke-passkey` for the ones you no longer have.
3. **Lost the domain** → `WEBAUTHN_RP_ID` has changed, so every passkey is
   invalid. Password plus recovery code still work; register new passkeys after.

---

## Development

Requires Node 22.9+, Python 3.11+ and a MySQL 8 server.

```sh
npm install
python3 -m venv .venv && .venv/bin/pip install -e ".[dev]"

cp .env.example .env
npm run build
npm run migrate
npm run admin -- create-admin
npm run dev               # http://localhost:1989
```

`.env.example` is the **production** template, so four values need changing for
local work:

| Value                      | Why                                                                               |
| -------------------------- | --------------------------------------------------------------------------------- |
| `NODE_ENV=development`     | Production refuses the placeholder password and insecure cookies                  |
| `DB_HOST=127.0.0.1`        | `db` is the compose service name; it resolves to nothing outside Docker           |
| `DB_PASSWORD=…`            | Whatever your local MySQL account uses                                            |
| `WEBAUTHN_RP_ID=localhost` | Already the default, and the only host a browser treats as secure over plain HTTP |

`start`, `dev`, `migrate` and `admin` load `.env` through Node's
`--env-file-if-exists`, which is why the minimum is 22.9 rather than 22.0.
Variables already set in the environment win over the file, so
`DB_HOST=other npm run migrate` still works. `npm test` deliberately does
**not** load it: the integration suites drop every table in the database they
are given, and they read `TEST_DB_*`, so pulling `.env` in would be a way to
lose a development database to a typo.

Browsers treat `http://localhost` as a secure context, so passkeys work
locally without TLS — but only for the exact host `localhost`, not
`127.0.0.1` and not a LAN address.

### Checks

```sh
npm run typecheck                    # tsc --noEmit
npm run lint                         # eslint
npm run format:check                 # prettier
npm test                             # vitest: unit + integration
.venv/bin/ruff check worker/         # python lint
.venv/bin/pytest                     # python tests
```

Integration tests need a MySQL server and **drop every table in the target
database**. Point them at a disposable one:

```sh
TEST_DB_HOST=127.0.0.1 TEST_DB_NAME=dissertation_test \
TEST_DB_USER=dissertation TEST_DB_PASSWORD=… npm test
```

With no database reachable they skip rather than fail, so the unit suites still
run. That is convenient locally and dangerous anywhere else — a run that
skipped every visibility test is green and proves nothing — so set
`REQUIRE_TEST_DB=1` to make an unreachable database an error instead.

### Continuous integration

`.github/workflows/ci.yml` runs the same gate on every pull request, in three
independent jobs:

| Job          | Runs                                                                                                                                                                                                                                                                    |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node`       | format, typecheck, lint, build, then vitest against a MySQL 8.4 service container with `REQUIRE_TEST_DB=1`                                                                                                                                                              |
| `python`     | the pinned pandoc, then ruff and pytest                                                                                                                                                                                                                                 |
| `migrations` | refuses a change that edits or deletes a migration already on `main`                                                                                                                                                                                                    |
| `docker`     | builds the image for amd64 and arm64 and smoke-tests each — runs as uid 1000, pandoc and tectonic present, every declared Python dependency installed, built assets landed, dev dependencies pruned                                                                     |
| `compose`    | brings `docker-compose.yml` up and checks what only a running stack shows — health, capability sets, which secrets each container holds, `preflight`, `enqueue-backup`, the published port — then starts the database again on a bind mount through the Unraid override |

A separate `codeql` workflow runs static analysis on both languages, and again
weekly on `main` — advisories arrive after a merge as well as before one.

`docker` and `compose` reach out to Debian mirrors and GitHub releases, so
they can go red without a code change; nothing depends on them.

`compose` is the only job that runs the file an operator deploys. The others
each test a piece — the image alone, the application against a service
container, the schema against a scratch database — and none of them would
notice a broken entrypoint order, a health check that cannot authenticate, a
capability set trimmed too far, or a credential reaching a container with no
code to read it. Each of those has been wrong here at least once. It runs once per architecture:
the arm64 job builds and executes under QEMU, which is slow but is the only
thing that proves the Dockerfile's aarch64 pandoc and tectonic downloads are
the right binaries rather than merely the right size.

The `node` job also enforces the rules that used to live only in `CLAUDE.md`:
what may bypass template autoescaping, the CSP's ban on inline styles and
un-nonced scripts, and the visibility chokepoint. Both audits
(`npm audit`, `pip-audit`) run against **production** dependencies only —
what actually ships, not what happens to be in a runner.

CI installs the **same pinned pandoc `.deb`** the image does
(`.github/scripts/install-pandoc.sh` and the `PANDOC_VERSION` arg in the
`Dockerfile`), so the end-to-end citation test validates the binary that
actually renders your dissertation. Bumping the version means changing both.

The base images are pinned the same way — `node:22-bookworm-slim` in the
`Dockerfile`, `mysql:8.4` in `docker-compose.yml` and in the service container
of every CI job that needs a database, each by digest with the tag kept beside
it for legibility.
A floating tag would let the image CI validated and the image a rebuild
produced be different base images, which is the one difference that never
shows up in a diff. The cost is that base security updates no longer arrive on
their own, so refresh the digests deliberately:

```sh
docker buildx imagetools inspect node:22-bookworm-slim --format '{{.Manifest.Digest}}'
docker buildx imagetools inspect mysql:8.4 --format '{{.Manifest.Digest}}'
```

The MySQL digest appears in several places and must match in all of them;
`check-invariants.mjs` fails the build when it does not.

### Layout

```
src/
  config.ts          Environment parsing and validation
  db/                Connection pool, migration runner
  auth/              Password, WebAuthn, sessions, CSRF, recovery codes
  content/           Repositories, the visibility chokepoint, slugs, audit
                     references, markdown, mentions, manuscripts, builds, graph
  citations/         CSL-JSON model, citeproc rendering, vendored CSL style
  files/             Hash-addressed storage, magic-byte typing, serving
  http/              Server assembly, security headers, error handling
  routes/            auth, admin-*, public-*
  views/             Nunjucks templates
  cli/               Administrative command line
public/js/           Vanilla enhancement: passkey, editor, graph
worker/              Python job runner and handlers
db/migrations/       Numbered SQL, each with a tested rollback
tests/               Vitest unit and integration suites
docs/                Installation, Unraid, updating
```

`CLAUDE.md` and `AGENTS.md` document the conventions and invariants for
anyone — human or agent — changing this code.

---

## License

GPL-3.0-or-later. See `LICENSE`.

The vendored Citation Style Language files under `src/citations/styles/` are
CC BY-SA 3.0 and belong to the CSL project; see the `NOTICE.md` beside them.
The writing page uses CodeMirror (MIT), bundled at build time from
`package-lock.json`.
