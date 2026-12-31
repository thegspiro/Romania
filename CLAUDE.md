# CLAUDE.md

Guidance for Claude Code and other agents working in this repository.
Read `README.md` first for what the project is; this file is about how to
change it without breaking it.

---

## The one thing that must never break

This application holds unpublished doctoral research about named people. The
single failure that would make it unusable is **material becoming readable
before the operator chose to publish it**.

Everything below follows from that.

`src/content/visibility.ts` is the only place that decides what a viewer may
see. Three invariants hold, and `tests/integration/visibility.test.ts` pins
each one:

1. **A private item is 404, never 403.** A 403 confirms the item exists at
   that slug, and confirmation is itself a disclosure here.
2. **A public page never leaks a private reference.** Not its title, not its
   slug, not its id — it renders as plain text, not a link.
3. **File bytes go through a route that re-checks visibility** on every
   request. Storage keys are content hashes and are never guessable.

Rules that follow:

- Every read path takes a `Viewer` and applies `visibilityFilter`.
- **Never write `visibility = 'public'` into a WHERE clause anywhere else.**
  One chokepoint is auditable; a rule scattered across handlers is not.
- New content defaults to `private` in the schema. Do not change that default.
- A visibility filter supplied by a query string is honoured only for an
  administrator — otherwise `?visibility=private` becomes an enumeration tool.
- There is **one** exception, and it lives inside the chokepoint rather than
  around it: a `share` viewer. A valid share link widens `visibilityFilter` by
  exactly one content item id and nothing else, so a private person, source or
  essay named in the shared chapter stays withheld from the holder. It is
  expressed as a `Viewer` kind on purpose — a share served by a read that
  skipped the filter would mean two answers to "may this viewer see this?", and
  only one of them auditable. `tests/integration/share-links.test.ts` pins the
  widening and what it does not reach.
- `canView` deliberately does **not** honour a share viewer's extra id. It is
  asked about reference targets, and the answer for a link holder is the same
  as for a visitor: only if published.

---

## Architecture in one page

**One image, three roles.** `web` (Fastify + Nunjucks), `worker` (Python), and
a MySQL 8 database. The entrypoint's first argument selects the role.

**Content model.** Everything publishable is a `content_item` row plus a
kind-specific detail table keyed 1:1 on it. This exists so cross-referencing,
visibility, tagging, search and the relationship graph are implemented once.

> Adding an entity type = one detail table + one repository + templates.
> If a change requires touching how linking or visibility works, stop and
> reconsider the design — that is the seam this model exists to protect.

**Citations.** Sources are stored as CSL-JSON and rendered by citeproc against
a vendored CSL style, the 17th edition of Chicago. **Never hand-write Chicago formatting.** Chicago has
hundreds of edge cases; the style file already handles them.

**Job queue.** A MySQL table claimed with `FOR UPDATE SKIP LOCKED`. No Redis.
Enqueue in the same transaction as the data that caused the job.

**References are one syntax with two meanings**, parsed by
`src/content/references.ts`:

```
[[person:ion-antonescu|Antonescu]]   a mention  -> link on the web, plain text in print
[[cite:hooligan-year|45-47]]         a citation -> footnote on the web and in print
```

A third form is a footnote in the author's own words, in Pandoc's own syntax:

```
^[See also [[cite:hooligan-year|45]].]       a note -> footnote everywhere
```

`noteEnd` in `references.ts` is the one definition of where a note ends; the
renderer, the Pandoc rewrite and the snippets all call it. Written notes and
citations share one numbering, a repeated citation takes Chicago's short form
on the page as it does in print, and citations written side by side are one
note. The page renders through citeproc-js and the document through Pandoc, so
`tests/fixtures/written-notes.json` holds what **both** must print and both
suites read it. Change how either renders a note and that file is where to
start.

`mention` and `citation` rows are **projections of the prose**, rebuilt
wholesale by `rebuildReferences` in the same transaction as the save that
changed the text. Nothing else writes them — no diffing, no reconciliation
job, no admin form. That is what makes "everywhere this person is mentioned"
trustworthy, and it is why `mention` has no visibility column of its own: a
mention is exactly as visible as the item whose prose contains it.

Backlink reads filter on the **citing** item. A private essay naming a public
person must not surface on that person's public page.

`listUsesOfSource` is the "Cited by" list. The projections say which items use a
source; the paragraphs are read from the prose when asked, through
`blockAnchorsFor`, so `citation` needs no anchor column.

A `mention` also records `block_index`: which top-level block of the citing
prose the reference sat in, so a backlink lands on the paragraph rather than
the top of the page. It is part of the same projection — computed by
`blockAnchorsFor` from the numbering `renderProse` emits as `id="pN"`, so a
stored anchor always addresses a paragraph that exists. Both come from one
walk in `src/content/markdown.ts`; do not add a second.

**Chronology lives in `src/content/timeline.ts`.** Two rules follow from
`event_detail` storing partial dates in a `DATE` column:

- `1944-01-01` at `year` precision **means "1944"**. `formatEventDate` is the
  only place a stored date becomes a human one, so nothing else can claim a
  certainty the record does not carry. Templates print the string it returned.
- An event's **place is joined with the viewer's filter in the ON clause**, so
  a private place makes the place disappear, never the event. The result is
  indistinguishable from an event that was never given one.
- The precision ladder covers the clock too (`hour`, `minute`). A time is
  stored nullable and shown only when the precision reaches it, so coarsening
  an event's precision withdraws the claim without losing the value.
- The forms take a date as it is written ("December 1989", "1980s", "c. 1943")
  and `readTypedDate` takes the precision from it. A date that cannot be read is
  an error, never dropped. `readEventDates` keeps the stored columns of an end
  that was left as the form showed it, because they can hold more than they
  claim; a save that only fixed a title must not lose that.
- An event the sources will not date but do **place** carries `happened_after`
  edges instead. The chronology puts it at the start of the window its visible
  anchors allow and draws the whole window, marked as uncertain, so a reader
  cannot mistake it for a dated fact. Bounds are filtered on the edge **and**
  the anchor _before_ the window is computed: filtering afterwards would leave
  a private event's date deciding where a public one sits on the band, which
  discloses it without ever naming it.

Prose may embed a chronology as a fenced ```timeline block, resolved by
`resolveTimelineBlocks` before rendering (`resolveProse` asks for it together
with the references), so the published page, the admin preview and a compiled
document agree. For Pandoc, `timelinesToPandoc` turns the block into ordinary
Markdown in TypeScript, with the build's `Viewer` already applied; the worker
never learns the syntax exists.

A block prints the footnotes of each event's own account, as one footnote on its
line. `combinedFootnote` makes it, as Markdown with its references still in it,
so the page and the document withhold and number it like any other text. What
such a block prints is counted wherever the text's own notes are: the
bibliography, `manuscript_build_item`, `[source needed]`, the final check, and
the numbers on the writing screen, which cannot see it and is told by the
preview (`timelineNotes`).

**A relationship edge may carry an office and a period.** `role_title`,
`start_date`, `end_date` and `date_precision` live on `relationship`, not on
either endpoint, because an office is a property of the connection. Two posts
at one organization are two edges — which is why the unique key includes the
generated `period_key`, a STORED column folding NULL to `''`. Do not narrow
that key back to the bare triple: MySQL treats NULLs in a unique index as
distinct, so the old duplicate check only still works because of that column.

The graph accepts an optional year, and filters asserted edges by interval
overlap. An **undated edge is always drawn** — an unknown period is not an
absent one. The year is ANDed on top of `visibilityFilter`, never in place of
it; a filter that could make a private node reachable would be a leak, and
`tests/integration/graph.test.ts` pins that it cannot.

**A source is a leaf on the graph.** `src/content/graph-details.ts` adds the
sources cited in the items `buildGraph` reached, and what the panel says about
each item. Nothing walks on through a source: everybody in one book would be
joined by it, and "Connected through" would fill with them. It starts from nodes
that are already filtered and applies the filter again to both ends of every
read. The sentences in it go to the administrator only, because a stored
sentence can name something withdrawn since. `/graph/...json` serves the
described graph, and the page lists the same sources as text for a reader
without the script. A chapter's graph is `buildWritingGraph`: what the text
names, with the second hop walked only for the edges between them.

**"How are these two connected?" walks the graph's own query.**
`src/content/connections.ts` searches from both ends through `neighboursOf`,
exported from `graph.ts` for it, so the filter on the edge and both of its ends
is the graph's and nobody else's. Three rules:

- **Writing is never a waypoint.** Two people named in one chapter are joined
  by the author's prose, which is not evidence about them. An essay may be an
  end someone asks about, never a step in the middle.
- **A step says what it rests on and when.** Routes that lean on mentions rank
  below routes that do not, and a mention is never dated. Against a cutoff, a
  step is `before` only if the latest reading of its date is; "1989" against
  16 December 1989 is `uncertain`. Do not round that to `before`: the page
  exists to test claims of prior involvement, and a year does not vouch for its
  month.
- **It is an administrator's page.** Whether a visitor is offered a reading of
  the corpus as routes between named people is a publishing decision nobody has
  made. The read takes a `Viewer` anyway, so moving it out costs no second rule.

**Being named together is counted, never walked.**
`src/content/named-together.ts` pairs mentions that share a paragraph
(`from_item_id` and `block_index`) of one text. Three rules:

- The citing text **and** both items are filtered for the viewer. A private
  chapter naming two public people adds nothing for a visitor; a private person
  beside a public one is not listed.
- It never adds an item to a drawing or a route. `describeGraph` draws
  `together` lines only between nodes `buildGraph` already reached, and the
  drawing's reachability walk does not follow them. Two people in one paragraph
  are not connected by it, which is why `connections.ts` does not use it.
- It is sent to an administrator only: on the drawing, and as "Often named
  with" in the editor, where "Nothing recorded" marks a pair with no
  relationship. It points; the operator decides.

**Who reported to whom is read from the records as printed.**
`src/content/reporting.ts` groups government records by `from_party` and
`to_party`. Three rules:

- The record is never rewritten. A spelling is folded by `normaliseParty`
  and grouped under an organization only through `record_party_alias`
  (migration 0026), which is working data with no visibility column. The
  organization is filtered on every read, so a visitor sees the spelling, not
  a private organization's title.
- Several recipients split on `;` and line breaks, never on commas, which
  too many agency names contain.
- A document is dated to the precision of its CSL `issued` date. A range
  counts only what certainly falls inside it, and a cutoff uses `timingOf`
  from `connections.ts`, so "December 1989" is neither before nor after 16
  December.

**The vocabulary is typed, and the typing is a chokepoint too.**
`relationship_predicate.domain_kinds` and `range_kinds` say which kinds a verb
joins; migration 0014 seeds them and `/admin/vocabulary` edits them. Three
rules follow:

- **NULL means unconstrained, and is the default.** A predicate nobody has
  typed behaves exactly as it did before the columns existed, which is what
  makes the migration safe on a corpus already full of edges. An _empty_ set
  reads as NULL rather than as "connects nothing": a verb that joins nothing
  could never be used, so unticking every box means "no opinion". Retiring a
  verb is deleting it.
- **The check is in `createRelationship`, not in the route.** Same argument as
  visibility: one place to audit, and no second copy in a handler to fall out
  of step. `setEventBounds` writes `happened_after` rows directly and is
  unaffected — it only ever joins two events, which is what that verb is typed
  for.
- **Nothing is re-checked retroactively.** Typing governs what may be asserted
  from now on. An edge recorded while a verb was untyped stays exactly as it
  is, and a rollback of 0014 loses the typing and no edges at all.

`listPredicateChoices(db, kind)` filters the picker to the readings that make
sense on that page — a place offers "Birthplace of", not "Born in" — on the
server, so it holds with JavaScript off. `associated_with` is deliberately left
untyped: it is the escape hatch for a connection the vocabulary has no verb
for, and typing it would remove the only way to record one.

**An artifact's transcription is its prose column.** Like an essay's body and
an agent's biography, it goes through `rebuildReferences` in the save
transaction -- `createArtifact` and `updateArtifact` both call it, and nothing
else writes `mention`. One prose column per kind, for the reason the entity
specs give: the projection is rebuilt wholesale from one string, and a
mention's context and paragraph anchor have to point somewhere definite.

It renders through `renderProse` with the request's viewer, so the
visible/not-visible decision stays in the renderer rather than being made again
on the page. Its written notes are listed under it, as an essay's are.

`transcription_language` is deliberately not `content_item.language`: one
describes the text, the other the catalogue record, and a German order in a
Romanian archive needs both.

**Storage has two backends, and the interface is the chokepoint.**
`src/files/backend.ts` and `worker/storage.py` each implement `local` and
`s3`; `STORAGE_BACKEND` picks one. Storage keys are identical either way, so
the database, every URL and the reference syntax are backend-independent --
switching is a config change plus `admin storage migrate`, never a migration.
Four rules ride on it:

- **There is no presigned-URL method, and there must not be.** A presigned URL
  is a bearer token that outlives the visibility check that minted it and
  carries the storage key in plain sight. Adding one moves the access decision
  out of `findServableFile` and into a URL nobody can revoke, which is
  invariant 3 undone. Bytes stream through the application.
- **Key validation is identical on both backends.** Traversal cannot escape a
  bucket, but a key nothing else can address is still a bug, and a rule
  enforced on one backend and not the other is the kind that rots.
  `assertSafeKey` runs in both, in both languages.
- **An upload is hashed into a local scratch file before it is stored.** The
  key is the SHA-256 of the contents, so it is not known until the last byte
  arrives; buffering to disk rather than memory is what keeps a 200 MB scan
  from being held in RAM to be stored. `STORAGE_ROOT` is therefore required
  under **both** backends -- it stops being where things are kept, not where
  they are handled.
- **The worker never hands an object store to Pandoc or Pillow.** Both want a
  real file, so a job fetches to a temporary directory, works there, and puts
  the result back. With the local backend nothing is copied.

`admin storage migrate` is driven by `file_object` and `file_derivative`, not
by a directory walk: a file on disk that no row points at is not part of the
corpus, and copying it would import somebody's stray backup into the bucket.
It copies, never moves, so switching back is possible.

**The backup job's file archive covers `local` only.** Under `s3` there is no
directory to tar, and streaming a bucket through the worker on a schedule is
an egress bill rather than a backup. It logs, loudly, that files were not
archived -- a backup that quietly holds less than the operator believes is
worse than none, because it is discovered during a restore.

**A file can be owned by an artifact or a source.** `FILE_OWNERS` in
`src/files/repository.ts` is the one place that names them, so adding a third
owner is editing that constant and nothing else. Two rules ride on it:

- `findServableFile` is invariant 3 in one query. A `file_object` that **no**
  item owns stays unreachable through `/files/:id/:variant` -- that is what
  keeps a compiled manuscript build off this route, and it must survive any
  change to the join.
- Storage is content-addressed, so one file may have several owners. The rule
  is **servable if any owning item is visible**: the bytes are one object, and
  there is no coherent way for them to be public and private at once.
  `tests/integration/source-files.test.ts` states that outright so it reads as
  a decision rather than an accident of a `LIMIT 1`.

Detaching a file clears the column and leaves `file_object` alone, because
another item may still own it.

**The export exists so the research can leave.** `src/content/export.ts`
writes Markdown, CSL-JSON and a JSON catalogue -- deliberately nothing this
application invented, because the risk to a five-year dissertation is not a
bug, it is that nobody can build the image in 2031.

- Reference syntax is exported **as written**. Resolving `[[cite:x]]` into a
  link here would bake this application's idea of a reference into the copy
  meant to outlive it. It is already readable text keyed to a slug.
- Every read goes through a repository, so `visibilityFilter` applies. A
  `--public` export is assembled with `ANONYMOUS` and is the same kind of
  object as a `public` manuscript build: one file holding everything at once.
  `tests/integration/export.test.ts` pins that it leaks no private prose, no
  private artifact, no private note on a source, and no storage key.
- `artifactFileKeys` is the one read that goes around `ArtifactRecord`, because
  no _page_ needs a storage key and an export does. It applies the filter like
  anything else; keep it that way.

`scripts/restore-rehearsal.sh` runs the whole drill and CI runs it on every
pull request. Three things it is written to avoid, all of which bit this script
before it worked: POSIX sh has no `pipefail` and `set -e` sees only the last
command of a pipeline, so the export is captured to a file rather than piped
into `sed`; a failed count query must not fall back to `0`, because two zeroes
compare equal and the check would pass having compared nothing; and the drill
creates a scratch database, which the application's user is not expected to be
allowed to do -- hence `REHEARSAL_DB_USER`, and a step 0 that proves the
privilege before a backup has been written.

**Essay revisions are append-only, and written in the save transaction.**
`essay_revision` holds whole snapshots, not diffs -- the row _is_ the text, so
there is no reconstruction step that could be wrong. Three rules:

- A revision records the state **after** a save, so the newest revision always
  equals `essay_detail`. `tests/integration/essay-revisions.test.ts` pins that.
  Change it and "restore revision N" is off by one.
- Revision numbers are allocated inside `updateEssay`'s transaction, which
  already holds `FOR UPDATE` on the `content_item` row. That lock is what stops
  two saves claiming one number; do not move the numbering outside it.
- **Restoring is an ordinary save.** It goes through `updateEssay`, so
  `rebuildReferences` runs and a new revision is appended. Nothing rewinds and
  nothing in the history is rewritten. A restore must never carry `visibility`
  back: publication is a decision about now, and silently republishing old
  prose is exactly the disclosure this application exists to prevent.

The revision reads take no `Viewer` on purpose -- a revision is unpublished
draft text by definition, the routes are behind the admin guard and check the
essay with `findEssayById` first, and there is no public path to one. Do not
add a viewer parameter; it would imply there could be.

**The working copy is not the essay.** The editor autosaves into `essay_draft`
through `src/content/drafts.ts`, and nothing public reads that table. Three
rules:

- An autosave never touches `essay_detail`, `mention`, `citation` or
  `essay_revision`. Saving keystrokes into the essay would publish half-written
  sentences and rebuild the projections several times a minute.
- `updateEssay` takes an optional `SaveExpectation`: the revision and the
  working-copy version the form was opened on. Either having moved throws
  `EssayConflictError`, and the route shows both texts. A caller that passes
  none -- restoring a revision -- is replacing text on purpose, and leaves the
  working copy alone rather than discarding typing nobody saved.
- Bodies are compared with `sameProse`, because a browser submits a textarea
  with CRLF and hands a script the same text with LF. Comparing bytes would
  report a conflict between a window and itself.

**The writing page is a view of the textarea, not a second editor.**
`public/js/writing.js` mirrors `#bodyMarkdown` both ways and announces its
changes as `input` events on it, so autosave, the picker and the panel know
nothing about CodeMirror, and the form still works if the bundle never loads.
Keep it that way: a feature that asks the CodeMirror view for the text breaks
the plain view. Positions come from `scanProse` in
`src/content/prose-tokens.ts`, bundled for the browser by `vendor-assets.mjs`
from the same reference parser the renderer uses; its test holds the numbers it
shows to the numbers `renderProse` prints. The view mounts in a shadow root
because CodeMirror writes style rules the CSP refuses anywhere else. That is
the answer to it, not `unsafe-inline`.

**The panel beside the text reads the text, not the projections.**
`src/content/section-material.ts` works from the editor's unsaved prose, so what
this section cites and names comes from `parseReferences`; `mention` and
`citation` are asked only about _other_ pieces. Three rules:

- A related source always carries its reasons. Do not add one that cannot say
  why it is there.
- `source_link` is private working data with no visibility column, because no
  public page reads it. It is not a `relationship`: that is a statement about
  history, and may be published. The full private export carries the links;
  a public one must not.
- The panel never links a name by itself. `findUnlinkedNames` points, and the
  operator decides whether that Ion Popescu is this one.

**A mark says what is unfinished, and only the author may know.** The three
codes are defined in `src/content/marks.ts`, which imports nothing because the
browser bundles it. Rules:

- `withoutPrivateMarks` is what everybody but the author reads, and every road
  out goes through it: `renderProse`, `renderFragment`, `assembleDocument`, the
  build's abstract and a public export. A new place that hands out prose must
  call it. Snippets are cut by position, so they use `maskMarks`, which moves
  nothing; a listing that searches prose uses `searchableProse`, or a visitor
  could look for "come-back".
- It prints `\[source needed\]` escaped. Unescaped, the words beside a
  citation or a parenthesis become a link in Pandoc or on the page.
- It never adds or removes a line, which is what keeps `block_index` right.
- `writing_mark` is a projection, rebuilt by `rebuildReferences` like
  `mention`. `writing_mark_note` is not: it is typed by the author and keyed by
  the code alone, so a note follows a passage to another chapter and comes back
  when a revision is restored. Do not delete notes whose code is gone.
- `manuscript_build.source_needed_count` is taken when the document is
  assembled. `publishBuild` asks about the file, not about the text as it is
  now.

**A claim is recorded once and placed by a code.** `[[my-claim:code]]` in the
text says where; `src/content/claims.ts` holds what it says and which sources
agree or disagree. Rules:

- It is not a mark: `parseMarks` does not return it, and `withPrintedMarks`
  removes it. No version of the document prints a claim.
- It is not a `content_item`, so nothing can publish one. Do not make it one to
  get tags or search.
- `claim_place` is a projection, rebuilt by `rebuildReferences`. `claim` is
  not: deleting the sentence keeps the claim. Saving a code nothing stands
  behind creates a claim from the sentence before it, which is why a claim
  still in the text cannot be deleted.
- Nothing suggests a source's position. The operator says it.

**A Word import is a proposal until it is confirmed.** The worker reads the
file and cuts it into pieces; `createFromImport` creates them, all private, in
one transaction. Rules:

- The draft lives only on its `word_import` row, and leaves it as soon as it
  can: the file once it has been read, the proposal once the pieces exist.
- The worker decides nothing the author should. A quotation without a citation
  and a note in brackets come back as slots in private-use characters
  (`worker/jobs/word_import.py` writes them, `fillSlots` settles them).
  Unticked, a slot leaves the text exactly as the document had it.
- Every word of the document is in some piece, and a test counts them. A block
  or inline type nobody handled must still give up its words.
- A failure is recorded on the row and not raised: the operator is looking at
  the page, and a retry would read the same bytes the same way.

**The text of a source is the operator's alone, whatever the source is.**
`src/content/source-text.ts` holds it, page by page, and it is mostly other
people's published work. Rules:

- Every read there refuses anybody but an administrator by itself, and does not
  look at the source's visibility. Publishing a source must never publish its
  text, so do not add it to a page, a share link, site search or a build. A
  private export carries it; a public one must not.
- A page with no printed number has a NULL label and is quoted without a page.
  Never fill it from the position: that number is ours, and a footnote would
  print it.
- `src/content/quotation.ts` is what a quoted passage looks like in the text. It
  imports nothing, because the browser bundles it, and it escapes the passage so
  that a source's own brackets cannot become our reference syntax.
- The text of the files used to try this is not in the repository. Test files
  are invented.

**The final check reads what a document made now would hold.**
`src/content/final-check.ts` goes through `printedSections` and the parts that
are on, so a piece that is switched off is not reported. It reports and never
changes anything. `src/content/quotation-check.ts` compares letters and digits
only; before making it stricter, note that a false alarm on every tenth
quotation is a check nobody reads. A record the footnote needs is listed in
`missingDetails` in `csl.ts`, beside the model it reads.

**The committee copy is a layout, and its rules are in `requestBuild`.** Rules:

- It is refused while the assembled document still prints `[source needed]`, for
  a public audience, and for anything but a PDF or a Word file. The outline's
  form refuses it too, so that it is only made where the final check is read.
- `src/content/committee-format.ts` holds what the university asks. The page
  settings are copied into `manuscript_build.choices`, so a file is made to the
  settings of its day. The worker matches every value against its own list
  before it reaches TeX.
- A university's Word template is never used for a public build: its header and
  footer are words nothing has checked. No item owns the file, so
  `/files/:id/:variant` answers 404 for it.
- Word starts page numbers again only at a section, and Pandoc writes one
  section. `layout.lua` leaves a marker where the chapters start and
  `worker/word_layout.py` turns it into a section break.

**An upload's token is checked in the `preHandler`, not by its handler.** A
multipart form's fields are in its stream, so the hook reads the first file and
the fields before it, checks `_csrf`, and leaves the file on `request.upload`.
A handler that calls `request.file()` itself gets nothing, and a form that puts
`_csrf` after the file is refused.

**Search is a query, not an index.** `src/content/search.ts` spans the kinds
that the per-kind `?q=` listings leave separate. `db/migrations/0002` records
why there is no FULLTEXT index -- `innodb_ft_min_token_size` silently drops
terms shorter than three characters, and `utf8mb4_0900_ai_ci` already makes
`LIKE` accent-blind, so "Iasi" finds "Iasi" written with diacritics. Two rules:

- **Every branch of the union applies `visibilityFilter`.** A union is the
  shape where one forgotten branch leaks while the other six still behave,
  so the branches are generated from one description of each kind rather than
  written out by hand, and `tests/integration/search.test.ts` asserts a
  private item of _every_ kind stays invisible.
- **A snippet cuts nothing until every reference is resolved.** Prose holds
  `[[person:slug]]`, so text cut from raw Markdown would print a private slug.
  `readableProse` rewrites every reference first, and a reference the viewer
  may not follow contributes nothing at all -- not the marker the page shows,
  because a result set is a list of fragments and a row of markers reads as
  noise rather than as prose.
- **The union is executed once.** `COUNT(*) OVER ()` returns the page and its
  total together; the old shape ran the whole union twice, and scanning prose
  is where the entire cost is. The one exception is a page past the end, which
  returns no rows and so no window count -- that asks for the count separately
  rather than reporting zero for a search that has results.
- **A near-miss pass runs only when nothing matched**, widening each term to a
  leading prefix so `antonesco` finds `Antonescu`. It sets `approximate` on the
  result and the page says so. Near-misses presented as matches are how the
  wrong person ends up in a footnote, so that flag is not decoration -- do not
  drop it, and do not let the fallback run when the strict pass had hits.

**The source form hides fields, and never drops one.**
`src/citations/source-fields.ts` says which fields a type shows first, and
`public/js/source-form.js` does the hiding. A field that holds something is
always shown, whatever the type: the style prints nearly every variable for
nearly every type, so a hidden value would be a hidden part of a footnote. A new
form field goes in one of its two lists, and a test compares them with the
template.

The names on that form are one text field per role, a name to a line, and the
boxes the script draws only write into it. A line the operator did not touch
stays byte for byte as `formatCreators` wrote it, because `carryUneditedCsl`
matches stored names by their line. `readName` and `writeName` in the script
follow `parseCreators`; change one and change the other. The footnote beside the
form comes from `previewCsl`, which must build what `updateSource` stores.

**A government record is a choice on the form, not a stored type.** CSL has no
such type. `recordType` says what is stored for the choice, and
`isGovernmentRecord` which sources are shown as one.

**The timeline offers names, and an offer is a disclosure.**
`listTimelineChoices` reads the connections of `relatedEventIds` from the other
end, with the same filter at every hop. Change one and change the other. A name
that was asked for and is not offered is shown as the code in the address, the
same for a private item as for one that does not exist.

**Languages and countries are chosen by name and stored as codes.**
`languageField` and `countryField` in `partials/macros.njk` are the only
dropdowns of them, and both keep a stored value their list does not have.

**On a phone the writing tools stay at the top, on a wide screen the save bar
does.** `barHeight` in `public/js/writing.js` asks which, so the cursor is never
under it. The two menus of the page are HTML popovers and need no script; the
rules that fold them are inside `@supports`, so an old browser shows the links.

**What finds a source is one list.** `src/content/source-search.ts` names the
authors, years and identifiers inside `csl_json`, and the source list, the
corpus search and the editor's picker all read it. Its JSON is collated like the
text columns, or accents would matter there and nowhere else. The CSL `note` is
not on it: that field is private, and a search is a way to read it.
`matchEveryWord` in `search.ts` applies it for all three. The texts of sources
are searched with `parseSearchQuery` instead, exactly as typed.

Snippets are returned as `{ text, match }` segments rather than markup, so
highlighting never needs `| safe`.

**A catalogue title is never substituted for a reference the reader may not
follow.** The prose names a slug; the title is a different string the operator
never wrote into the sentence, and it can say far more than they did -- "Maria
Doe (informant, dosar 2231)" where the prose said only `[[person:maria-doe]]`.
The rule applies wherever a reference becomes text, and the two places differ
only in what they can ask:

- `renderProse` decides at read time and holds a `Viewer`, so it asks about
  this reader. Without the operator's own display text there is nothing left
  that is safe to say, so it renders `[Reference withheld]` -- the same marker,
  and the same markup, a withheld citation has always used. The slug is not a
  fallback either: invariant 2 rules out the slug exactly as it rules out the
  title.
- `rebuildReferences` writes the stored context snippet at save time, has no
  `Viewer` and cannot have one -- the row is written once and read by
  everybody -- so it asks whether _anyone_ may see the target, via
  `canView(ANONYMOUS, ...)`. This was the worse of the two: a public essay
  naming a private person and a public one put the private person's title into
  the snippet shown on the **public** person's page, to anybody, and no
  read-time check ever looked at it again.

- `assembleDocument` decides at build time and holds the build's `Viewer` --
  `ANONYMOUS` for a `public` build -- so it asks about that audience. It fills
  `titles` with the marker for a withheld target and hands
  `referencesToPandoc` a set of citable slugs, because a citation to a source
  the viewer may not see is dropped from the bibliography and would otherwise
  still be emitted as `[@slug]`: a private slug printed into the document, and
  a key pointing at nothing. `referencesToPandoc` makes **no** visibility
  decision of its own -- both arguments arrive filtered, and its required
  fourth parameter is what stops a caller forgetting the second one.

`mention.anchor_text` is the deliberate exception, and stays the target's
title: it names the row's own target, and a backlink list carrying it is only
ever rendered on that target's page -- which a reader who may not see the
target cannot open.

**A stored sentence is refreshed when a title in it changes.** `mention.context`
prints the titles its references had when it was written, on the page of
everything it names, so withdrawing or renaming one item makes sentences on
other pages wrong. Rules:

- A function that updates the title or visibility of an existing item runs its
  save through `changeItem`, or calls `refreshItemsNaming` after it.
  `tests/integration/withheld-references.test.ts` lists every such write; add a
  new one there.
- The refresh runs **after** the change is committed. Inside that transaction, a
  rebuild that could not get a lock would roll the withdrawal back.
- `reprojectAll` is the safety net for what a refresh cannot reach: a changed
  derivation, a title the worker took from Zotero, a restored backup, a refresh
  that failed. The web service runs it nightly from the sweep in `src/index.ts`
  (`src/content/nightly.ts` says when), and `admin reproject` runs it now. It is
  not in the worker, which must not parse references.
- It is not a reconciliation job. Every item goes through `rebuildReferences`
  over its own prose, taking the `FOR UPDATE` lock a save takes, so there is
  still only one thing that writes `mention` and `citation`. It passes
  `'refresh'`, because the author saved nothing: a private note on a mark stays
  with the chapter it was last saved in.
- `rebuildReferences` reads titles with a lock (`holdTargets`). A plain read
  answers from before a withdrawal that was committed during the save.

**A map is a second view of rows the place pages already show.**
`src/content/places.ts` reads through `visibilityFilter` like anything else, so
a private place is _absent_ from the overview rather than withheld with a gap,
and `/map/places.json` is filtered identically -- it is the same read, not a
way around it. A place with no coordinates is simply not a point; an unmapped
place and a place that does not exist look the same, which is the intended
behaviour.

`geocode_precision` travels with every point and the marker says which it is. A
town geocoded to its modern centre is not evidence about where a building stood
in 1941, and a map is the one surface where being approximately right reads as
being precisely right.

**The tile host is the only third party this application can ever contact, and
it is off by default.** `MAP_TILE_URL` unset means markers on a plain canvas and
no request leaving this origin -- which is the same rule that vendors browser
libraries instead of loading them from a CDN. Tiles are worse than a library
CDN, and that is why the default is off rather than a helpful OpenStreetMap
URL: tile requests encode the coordinates and zoom being viewed, so the host
learns which places are being read, including the private ones an administrator
is reviewing. Set, exactly one origin is added to `img-src` and nowhere else;
`tileOrigin` parses it from the template, and a `{s}` subdomain placeholder is
rejected at startup because a pattern cannot become one CSP source.

**Geocoding is queued, never called from the web.** The button enqueues
`place.geocode` and `worker/jobs/geocode.py` does the lookup, for the same
reason the Zotero key lives only in the worker. The payload key is
`contentItemId` -- the worker's name for it, not the web's. The handler refuses
to overwrite coordinates entered by hand, so a stray click cannot replace the
operator's own judgement about where something was.

**Zotero sync pulls; it never pushes.** `worker/jobs/zotero_sync.py` is the
only thing that talks to the API, and the web service never holds the key --
it enqueues `zotero.sync` and reads the state back for the listing. That was
true of the code and false of the container until `docker-compose.yml` emptied
`ZOTERO_API_KEY` for `web`: `env_file` loads the whole of `.env` everywhere it
appears, and an environment variable is readable from `/proc` whether or not
anything reads it. `check-invariants.mjs` now fails on the next credential
that arrives the same way. Two
invariants make a repeated sync safe:

- `source_zotero_link` is unique on `(library_type, library_id, item_key)`.
  That is what makes the sync an upsert rather than an append, and why a run
  that failed halfway can simply be retried.
- **The slug is set once, at creation.** References are keyed to it, so a title
  corrected in Zotero updates the title and never the URL.

`_merge_local_fields` carries `archive`, `archive_location`, `call-number` and
`accessed` forward from the stored record. Those live in `csl_json` _and_ in a
column, and Chicago renders them from the JSON -- dropping the merge would take
a call number out of every footnote while the column still showed it. Do not
"simplify" the update into a straight replacement.

A deletion in Zotero sets `deleted_in_zotero_at` and stops. Deleting the source
would leave a dangling `[[cite:...]]` in prose already written.

**A share link is a credential, and `resolveShare` is the only door.** It
hashes the token, looks it up, and refuses expired and revoked links; every
caller goes through it, so the two checks cannot be remembered at one call site
and forgotten at another. The refusal reason is logged and never returned --
unknown, expired and revoked all answer 404, because distinguishing them says
whether a chapter exists behind a guessed token.

- Only `sha256(token)` is stored, like a session token and a recovery code.
  The token is returned once, by `issueShare`, and cannot be recovered.
- `essay_share_comment.share_id` is ON DELETE SET NULL, not CASCADE: revoking
  a link must not delete the feedback that came through it.
- `block_index` on a comment is an anchor, not a foreign key. Prose is edited,
  and a comment whose paragraph is gone is shown unanchored rather than
  discarded.
- `/review/` responses are `no-store` and `no-referrer`. The credential is in
  the URL, so a referrer header would hand it to every host the page links to.

**Manuscripts are a flat ordered list with a depth column**, not a
self-referencing tree. Ordering, prev/next, subtree moves and compilation are
all simple walks over it, and MySQL's self-referencing foreign keys have
awkward cascade behaviour. It renders as a nested outline regardless.
`src/content/outline.ts` is the only thing that reorders it: `placeBranch` moves
a piece with the deeper rows after it and holds the depth to what the place
allows, and `public/js/outline.js` repeats those limits only to draw the line.
Status, targets and marks are read there for an administrator and are not on
`listSections`, which visitors use.

**A version's name is not part of the version.** `essay_revision_name` points at
a revision and nothing updates the revision. One may have several names, because
a chapter untouched between two occasions is the same version at both.

**Compilation: TypeScript assembles, Python renders.** The web app walks the
outline for a `Viewer`, demotes headings, rewrites references into Pandoc
syntax and stages `document.md` plus `references.json`; the worker runs
Pandoc over them and stores the output.

> The worker makes **no visibility decisions** and does no reference parsing.
> Moving either into `worker/` would put a second copy of the rule outside the
> chokepoint, or a second parser to fall out of step. Don't.

Which means the assembly is the last place a withheld reference can be caught,
and `tests/integration/build-assembly.test.ts` pins both halves against a real
assembly rather than against the rewrite in isolation -- the defect was in what
`assembleDocument` handed the rewrite, not in the rewrite itself.

**Front and back matter are text like any other.** `src/content/document-parts.ts`
holds the parts, their order and their switches; `assembleDocument` puts each
through the same reference rewrite as a chapter, for the build's viewer. The
abstract used to go out in Pandoc's metadata, unresolved: do not put prose
there again. Rules:

- Where a part starts is an empty marker block (`partMarker`), read by
  `worker/filters/layout.lua`, which knows about pages and not about people. It
  is a marker and not a wrapper so that an unclosed fence in somebody's text
  cannot swallow the parts after it.
- A switch never deletes text. The rows in `manuscript_part` and
  `manuscript_section.is_on` are the usual choice; `manuscript_build.choices`
  is what one file had. Chapters have no switch.
- The `editing` layout prints the author's private marks. `requestBuild`
  refuses it for a public audience, not only the route.
- A build of one chapter cannot be published: the address is the manuscript's.
- The Python suite has no TeX, so it reads the LaTeX. The image smoke test is
  where all three PDF layouts meet the real Tectonic.

**An image in prose is resolved during assembly, not by Pandoc.** The prose
names `/files/:id/:variant`; `resolveImages` asks `findServableFile` for the
build's viewer and stages `images.json`, and `worker/filters/images.lua` swaps
in the fetched copy. An image that is not listed becomes its description, so
the worker still decides nothing, and an address such as `/etc/hostname` can
never read a file from the container.

**Only an `admin` build embeds images.** `requestBuild` stages an empty
`images.json` for a `public` one, which prints descriptions instead. The
download re-check knows items, not files, so an image detached from its item
would otherwise stay readable inside a published document after its own address
had begun answering 404. Embedding them needs a per-build record of files,
re-checked with the `findServableFile` rule on every download.

**Citations with nothing between them share one footnote.** `[@a][@b]` is a
reference link to Pandoc, which printed the first citation as text.
`referencesToPandoc` merges them, and escapes `;`, `@` and `[` in a locator.

**A source save starts from the stored CSL record.** `carryUneditedCsl` keeps
every variable the editor has no field for, and the full date or name behind
one left as displayed. Adding a form field means adding it to `FORM_FIELDS`,
or clearing it in the form will not clear it.

A compiled file holds many sections at once, so it is the one place a mistake
would leak everything. `manuscript_build.audience` records what it was
assembled for; a `public` build is assembled with `ANONYMOUS`. Compiled outputs
are deliberately not reachable through `/files/:id/:variant` — no artifact owns
them, so that route 404s for them, which is the intended behaviour and is
tested.

**A compiled document is downloadable only after it is published, and only
while everything inside it still is.** Compiling makes nothing public. An
administrator publishes one build, and `publishBuild` — not the route — holds
every condition: it succeeded, it produced bytes, it was assembled for
`public`, the manuscript itself is published, it records what went into it,
and none of those items has since been withdrawn. `manuscript_published_build`
is keyed on the manuscript, so "at most one published build" is a primary key
rather than a rule someone has to remember; publishing a newer one replaces the
older, which is what a reader following a stable URL should get.

`manuscript_build_item` is the record of what was assembled, written in the
same transaction as the build row, and `/manuscripts/:slug/download` re-checks
every one of those items on **every request** — invariant 3 applied to a file
that was written once. It holds the sections **and every other item whose
record was printed into the file**: each source that reached the bibliography
(its CSL record and what `citableCsl` fills from a government record), each
mention target whose title stood in for missing display text, and each event
in a timeline block with its place and the anchors that place an undated one.
A target printed only as the operator's own display text, or withheld behind
the marker, put nothing of its record in the file, so it is not recorded --
recording it would only block publishing. Two decisions ride on it:

- It has **no foreign key to `content_item`**. A cascade would delete the row
  when the chapter was deleted, leaving a build that appears to contain fewer
  items and is therefore _more_ servable. Without the key a deleted chapter
  fails the re-check instead.
- A build with **no recorded items cannot be published at all**. That is how a
  document compiled before the withholding fix is kept out of public reach
  without a version flag to remember: recompiling is the way forward, and
  recompiling is also what rewrites its withheld references.

Every refusal and every failed re-check answers 404, never 403. The admin
download route is unchanged and still serves any build, published or not, to an
authenticated administrator.

---

## Conventions

### TypeScript

- ESM throughout; import paths carry the `.js` extension (`NodeNext`).
- `strict` plus `noUncheckedIndexedAccess`. Do not weaken `tsconfig.json`.
- No `any`. Narrow `unknown` explicitly — request bodies arrive as `unknown`
  and are read field by field.
- `import type` for type-only imports (`verbatimModuleSyntax` is on).
- The server logs through Fastify's logger. `console` is allowed only in
  `src/cli/**` and `src/db/migrate.ts`, which are terminal programs.

### SQL

- **Always bound parameters.** Never build SQL from values by concatenation
  or interpolation.
- The application pool is created with `multipleStatements: false`. Only the
  migration runner enables it, and only for trusted files on disk.
- Two places legitimately write SQL text: `limitOffsetClause` (digits only,
  after asserting safe integers) and the alias in `visibilityFilter` (matched
  against a strict pattern). Do not add a third without the same rigour.
- Escape user input in `LIKE` patterns — see `escapeLike` in
  `src/content/sources.ts`. Unescaped, a search for `%` matches everything.

### Rate limiting, and why registration order matters

`@fastify/rate-limit` is registered **globally** in `buildServer`, so every
route is covered including ones added later — the alternative, a limiter
attached to the three handlers that serve files, is a rule the fourth would
have to remember.

Three things about it are load-bearing:

- **It is registered after the `onRequest` hook that sets `request.viewer`.**
  Fastify appends hooks in the order they are added during boot, so moving the
  call earlier runs the limiter before the viewer exists and the admin
  exemption throws. `tests/integration/rate-limit.test.ts` pins the exemption
  so that mistake fails loudly.
- **`errorResponseBuilder`'s return value is thrown**, not serialised, so it
  returns `tooManyRequests()` and the refusal renders through the ordinary
  error handler — a page, and `noindex`, like every other error. Returning a
  plain object instead gets the plugin's JSON and a 429 labelled "Bad request".
- **The key depends on `TRUST_PROXY`.** With it off, `request.ip` is the socket
  address, so behind a reverse proxy every visitor shares one bucket. That is
  why the default is generous rather than tight: a limit that takes the site
  down for everyone is not protection. Do not tighten it without deciding what
  happens in that deployment.

The store is in-memory, which is per process and resets on restart. That is
correct here — the limit sheds load, it does not lock an account out, so
there is nothing worth persisting and nothing worth a database write in front
of every request. The `login_attempt` table is durable for the opposite
reason: a lockout that a restart cleared would be no lockout.

### Fastify hooks — a real trap

Fastify decides how to drive a hook **from its arity**:

- Fewer than three parameters → Fastify awaits the returned value. A
  synchronous hook written this way **hangs every request**.
- Three parameters (`done`) → synchronous contract; a throw is routed to the
  error handler.

Use `async` when there is something to await, and the `done` form when there
is not. This bit us once already; both forms are in the codebase with
comments explaining which is which.

### Markdown

- markdown-it, configured `html: false`. Raw HTML in an essay body is escaped,
  not sanitised — there is nothing to get wrong later.
- References are a real **inline rule**, not a string substitution over the
  source. That is why `` `[[person:x]]` `` inside a code span stays literal.
- The renderer is the only place the visible/not-visible decision becomes
  markup. A target the viewer may not see renders as **escaped display text
  and nothing else** — no `href`, no `title`, no slug, no id.

### Templates

- Nunjucks with autoescape on.
- `| safe` is permitted **only** for citeproc output, which has already been
  through `sanitizeCitationHtml`, and for `renderProse` output, which is built
  by markdown-it with HTML disabled. Never mark user-supplied text safe.
- The CSP forbids inline styles and inline scripts. There are no `style=`
  attributes; scripts carry `nonce="{{ nonce }}"`.
- Every form carries `<input type="hidden" name="_csrf" value="{{ csrfToken }}">`.
- A script or style is named with `{{ asset('js/editor.js') }}`, never by its
  plain address. Browsers keep these files for a week, and the hash in the
  address is what stops an upgraded page from running last week's script.
- Client JavaScript is progressive enhancement. The editor's picker, the
  preview and the graph all have a server-rendered equivalent above them; if
  the script does not run, nothing is lost but convenience.

### Python

- `worker/` only. Ruff-clean, `line-length = 100`, Python 3.11 target.
- Handlers must be **idempotent**: the runner retries them.
- Type hints on everything; `from __future__ import annotations` at the top.

### Migrations

- Numbered SQL pairs: `NNNN_name.up.sql` and `NNNN_name.down.sql`.
- **Every up-migration needs a tested down-migration.** An untested rollback
  is discovered when a rollback is already needed.
- MySQL commits implicitly around DDL, so a failed migration cannot roll
  back. Write up-migrations to be **re-runnable** — use the `IF NOT EXISTS`
  and `INSERT IGNORE` forms.
- **Never edit an applied migration.** The runner stores a checksum and will
  refuse to start. Add a new migration instead.
- No ORM auto-migration, ever. The schema is reviewed as SQL, in the diff.

---

## Never do these

- Weaken the CSP, or add `unsafe-inline`.
- Store a session token, password or recovery code in plaintext. Sessions
  store `sha256(token)`; passwords and codes are Argon2id.
- Log a cookie, an `Authorization` header or a `Set-Cookie` (they are redacted
  in the logger config — do not remove that).
- Return a 403 where the existence of the item is itself sensitive.
- Restrict `authenticatorAttachment` or request attestation in the WebAuthn
  options. Both would hide Bitwarden and other credential managers from the
  browser's prompt, which is the operator's primary authenticator.
- Trust `X-Forwarded-*` unconditionally — `TRUST_PROXY` gates it, because
  without a proxy in front a client can spoof its own IP and defeat login
  throttling.
- Turn on `ALLOW_SEARCH_INDEXING` by default. Crawled research cannot be
  un-crawled.
- Add a client-side framework. The site is server-rendered HTML by choice.
- Load anything from a CDN. Browser libraries are vendored from `node_modules`
  by `scripts/vendor-assets.mjs`, so no third party sees a visitor's IP.
- Write to `mention` or `citation` from anywhere but `rebuildReferences`. A
  hand-edited projection is a listing that no longer matches the prose.
- Serve a compiled build to anyone but an authenticated administrator, unless
  it is the manuscript's published build and `findPublicDownload` has just
  re-checked every item in it. Never assemble a `public` build with anything
  but `ANONYMOUS`, and never publish a build whose `audience` is `admin`.
- Put a visibility decision, or reference parsing, into `worker/`.
- Hand out a presigned URL for stored bytes, or add a method to
  `StorageBackend` that returns one. It is a bearer token that outlives the
  check that minted it, and it prints the storage key.
- Leave a gap or a "withheld" placeholder where a private section was filtered
  out of a listing. The absence must be indistinguishable from never having
  existed.

---

## Before you claim a change is done

```sh
npm run typecheck && npm run lint && npm run format:check && npm test
.venv/bin/ruff check worker/ && .venv/bin/pytest
```

Integration tests need MySQL 8 and drop every table in the target database:

```sh
TEST_DB_HOST=127.0.0.1 TEST_DB_NAME=dissertation_test \
TEST_DB_USER=dissertation TEST_DB_PASSWORD=… npm test
```

Without a database they skip rather than fail — so **a green run does not mean
the integration tests ran.** Check the output, or set `REQUIRE_TEST_DB=1` to
turn an unreachable database into a failure:

```sh
REQUIRE_TEST_DB=1 npm test
```

CI sets it, so a pull request cannot go green with the visibility suites
silently absent. Locally it is opt-in, and without it the skip still works.

### Rules CI now enforces

These were prose until they were checks. `.github/scripts/check-invariants.mjs`
runs in the `node` job and fails on:

- a `| safe` whose expression is not on its allowlist,
- an inline `style=` attribute, or a `<script>` without a nonce,
- a `visibility = '<literal>'` in a `.ts` file outside
  `src/content/visibility.ts`,
- a `mysql:8.4` image that is not digest-pinned, or whose digest differs
  between `docker-compose.yml` and any CI service container,
- a secret-looking variable in `.env.example` that `src/` never looks up and
  the `web` service does not empty -- `env_file` hands the whole file to every
  service, so a worker-only credential otherwise reaches the internet-facing
  container as well.

The last one takes an escape hatch, because not every match is a viewer
decision -- an admin dashboard counting published items is not. Put
`visibility-literal-ok: <reason>` on the line or in the comment block directly
above it. An exception nobody wrote down is indistinguishable from a mistake,
which is why a reason is required rather than a bare marker.

Adding a `| safe` means editing `SAFE_ALLOWLIST` in that script. That friction
is the point; do not widen the pattern to avoid it.

`.github/scripts/check-migrations.sh` fails a pull request that modifies or
deletes a migration already on `main`. Adding one is fine -- that is how the
schema moves.

Run both locally before pushing:

```sh
node .github/scripts/check-invariants.mjs
./.github/scripts/check-migrations.sh origin/main
```

New or changed behaviour needs a test. Anything touching visibility, auth or
SQL needs an integration test against a real database, because that is where
the properties being asserted actually live.

---

## Where things are

| Concern                                     | File                                |
| ------------------------------------------- | ----------------------------------- |
| Who may see what                            | `src/content/visibility.ts`         |
| Share links, tokens, reviewer comments      | `src/content/sharing.ts`            |
| The reviewer's routes                       | `src/routes/review.ts`              |
| Config validation                           | `src/config.ts`                     |
| Chicago rendering, HTML sanitising          | `src/citations/render.ts`           |
| CSL-JSON model, form mapping                | `src/citations/csl.ts`              |
| The first admin page, what is waiting       | `src/content/dashboard.ts`          |
| Which fields a type of source shows         | `src/citations/source-fields.ts`    |
| Languages offered by name                   | `src/content/languages.ts`          |
| Countries offered by name                   | `src/content/countries.ts`          |
| Passkey ceremonies                          | `src/auth/webauthn.ts`              |
| Sessions, CSRF comparison, IP packing       | `src/auth/session.ts`               |
| Security headers, CSP, robots policy        | `src/http/security.ts`              |
| Request lifecycle                           | `src/http/server.ts`                |
| Slugs (mirrored in Python)                  | `src/content/slug.ts`               |
| Reference syntax, context extraction        | `src/content/references.ts`         |
| Prose → HTML, the visible/not decision      | `src/content/markdown.ts`           |
| Projections and backlinks                   | `src/content/mentions.ts`           |
| When the nightly run is due                 | `src/content/nightly.ts`            |
| Corpus export, portable formats             | `src/content/export.ts`             |
| Corpus-wide search, snippets                | `src/content/search.ts`             |
| Mappable places, geocode queueing           | `src/content/places.ts`             |
| Positions of formatted things in prose      | `src/content/prose-tokens.ts`       |
| Panel beside the text, related sources      | `src/content/section-material.ts`   |
| Private source links                        | `src/content/source-links.ts`       |
| Marks: syntax and what others see           | `src/content/marks.ts`              |
| Claims, positions, where they are made      | `src/content/claims.ts`             |
| Lists of marks, private notes               | `src/content/writing-marks.ts`      |
| Word import: proposal, choices, creation    | `src/content/word-import.ts`        |
| Text of sources, search, pages              | `src/content/source-text.ts`        |
| What is unfinished before it goes out       | `src/content/final-check.ts`        |
| What the university asks of a copy          | `src/content/committee-format.ts`   |
| Page numbers and styles of a Word file      | `worker/word_layout.py`             |
| Comparing quotations with source texts      | `src/content/quotation-check.ts`    |
| What a quoted passage looks like            | `src/content/quotation.ts`          |
| Reading an HTML file into pages             | `worker/jobs/source_text.py`        |
| Reading a .docx into pieces                 | `worker/jobs/word_import.py`        |
| Autosaved working copies                    | `src/content/drafts.ts`             |
| Essay revisions, restore rules              | `src/content/essays.ts`             |
| Line diff for the comparison view           | `src/content/diff.ts`               |
| Moving pieces of an outline, progress       | `src/content/outline.ts`            |
| Names for earlier versions                  | `src/content/revision-names.ts`     |
| Outline, navigation, assembly               | `src/content/manuscripts.ts`        |
| Build records, staging, enqueue, publishing | `src/content/builds.ts`             |
| Front and back matter, switches             | `src/content/document-parts.ts`     |
| Appendices started from the records         | `src/content/appendix-drafts.ts`    |
| Page layouts, contents, numbering           | `worker/filters/layout.lua`         |
| Graph traversal with per-hop filtering      | `src/content/graph.ts`              |
| Routes between two chosen items             | `src/content/connections.ts`        |
| Items named in the same paragraph           | `src/content/named-together.ts`     |
| Who reported to whom, party spellings       | `src/content/reporting.ts`          |
| Sources and details on the graph            | `src/content/graph-details.ts`      |
| Dates, chronological reads, the band        | `src/content/timeline.ts`           |
| Path safety, magic bytes, hashing           | `src/files/storage.ts`              |
| Storage backends, local and S3              | `src/files/backend.ts`              |
| Moving a corpus between backends            | `src/files/migrate.ts`              |
| Access-checked file lookup, file owners     | `src/files/repository.ts`           |
| Government-record catalogue, citation fill  | `src/content/government-records.ts` |
| Zotero sync, link and merge rules           | `worker/jobs/zotero_sync.py`        |
| Sync queueing and state for the admin       | `src/content/zotero.ts`             |
| Job runner                                  | `worker/runner.py`                  |
| Pandoc invocation                           | `worker/jobs/manuscript_compile.py` |

### The published image

`ghcr.io/thegspiro/romania` is built for `linux/amd64` and `linux/arm64` and
pushed by the `publish` job, which runs **only on a push to `main` or a `v*`
tag** and `needs` every other job. Two rules follow and should stay true:

- A pull request never publishes. A fork's token could not anyway, but the
  reason to state it is the other one: an image built from unreviewed code
  must not be the one an operator pulls.
- `packages: write` is granted to that job alone, not at workflow level, so
  nothing else can acquire the ability to publish by accident.
- **`needs` must not name `migrations`.** That job is `pull_request`-only, so
  on a push it is skipped -- and Actions skips any job whose `needs` names a
  skipped one. The first merge after `publish` was added went green having
  published nothing, because a skipped job reads as neither failure nor
  absence. Anything added to `needs` has to be able to run on a push.

`docker-compose.yml` names that image, so `up -d` pulls and `up -d --build`
still builds -- and the `compose` job builds under the same tag, because it
brings the stack up with `--no-build`. Change one and change the other.

**`APP_UID` and a published image are in tension, and it is not resolved.** The
uid is a build argument, so the published image is 1000:1000 and an operator
who needs another uid gives up pulling. That was a clean trade when every
install built; it is a real limitation now. `docs/unraid.md` states both paths
honestly rather than pretending the old rationale still holds.

### The Unraid templates

`unraid/dissertation-web.xml` and `unraid/dissertation-worker.xml` are
Community Applications templates -- one image, the role chosen by `<PostArgs>`,
which is the shape authentik uses on CA. They exist so the application can be
installed from the Unraid Docker tab; they are not a replacement for the
compose files, which remain what `docs/unraid.md` recommends.

A CA template describes **one container**, so these cannot express the stack.
Three things they make an operator keep in step by hand -- the database, an
identical `/data/files` on both containers, and the uid -- are exactly what the
compose files express for them. Say that plainly wherever they are documented
rather than selling the template path as equivalent.

**They restate configuration that lives in `.env.example`**, because a template
has no `env_file` to point at. That is a second copy, so `check-invariants.mjs`
fails when a template offers a `Type="Variable"` the file does not document --
a rename there otherwise leaves an operator setting a variable nothing reads.
The reverse is deliberately not checked: most of `.env.example` is optional and
a template exposing all of it would be unusable.

### Pinned images

Base images are pinned by digest with the tag kept beside them, for the reason
pandoc and tectonic are: a floating tag lets the image CI validated and the
image a rebuild produces be different, and that difference never appears in a
diff. The MySQL digest is written once per place that needs a database --
`docker-compose.yml`, and one service container per CI job -- so
`check-invariants.mjs` fails when any of them is unpinned or diverges, because
CI going green against a database nobody deploys is exactly what the pin exists
to prevent. It collects every occurrence rather than the first: a second
service container was added while that check existed, and a first-match version
would have called the tree clean with it still unpinned.

Pinning also freezes the base's own security updates, so refresh deliberately:

```sh
docker buildx imagetools inspect node:22-bookworm-slim --format '{{.Manifest.Digest}}'
docker buildx imagetools inspect mysql:8.4 --format '{{.Manifest.Digest}}'
```

Use the multi-arch index digest, not a per-platform one: the CI matrix builds
`linux/amd64` and `linux/arm64` from the same reference.

### Two implementations that must stay in step

`slugify` exists in **both** `src/content/slug.ts` and
`worker/jobs/bibliography_import.py`, because the worker creates sources
during an import. They must agree exactly, or the same title imported one way
and typed the other produces two different URLs.

Both suites read their cases from `tests/fixtures/slug-cases.json`. Editing
that file changes both at once, so the two implementations cannot drift while
both stay green — which two hand-kept copies could not actually guarantee.

**Storage keys are the second pair**, for the same structural reason: the
worker writes the derivatives the web service serves and the compiled
documents it hands to a reader. `originalKey` and `derivativeKey` exist in
`src/files/storage.ts` and `worker/storage.py`, and a shape that drifted would
orphan every existing file behind a 404 while every row in the database still
looked correct. `tests/fixtures/storage-keys.json` is read by
`tests/unit/files.test.ts` and `worker/tests/test_storage_backend.py`, and
carries the keys both must build **and** the keys both must refuse.

---

## What is deliberately not built yet

Public downloads of compiled documents used to be listed here, with a note that
`manuscript_build.audience` made it a config change rather than a rewrite. That
turned out to be half true: the column was the right place to start from, and
the work was in the two rules around it -- an explicit publish action, and a
record of what went into each document so every request can re-check it.

A search service such as Meilisearch remains the one **side-cart** candidate,
and nothing needs it today. Corpus-wide search shipped as `src/content/search.ts`
-- a union of per-kind reads, no index and no new service -- which is the
precedent holding: reach for a separate service only when something truly
cannot live in the application, not to avoid writing a query.

That was measured rather than assumed, against a synthetic corpus of 50,000
items including 1,518 chapter-length essays (72 MB):

| items  | p50         |
| ------ | ----------- |
| 500    | 14--36 ms   |
| 2,000  | 30--47 ms   |
| 10,000 | 104--197 ms |
| 50,000 | 450--930 ms |

A single researcher's corpus is one to five thousand items, where search is
tens of milliseconds. Speed is not the reason to add a service, and 50,000
items is already far past one dissertation.

What an engine would genuinely add is typo tolerance: `LIKE` cannot find
`Antonescu` from `antonesco`, and no amount of SQL makes it. The prefix
fallback above covers a misremembered ending and honestly not much more. If
that limit ever becomes the thing that hurts, the design to build is an
**ID-only index** -- Meilisearch returns candidate ids, and the application
loads them through `visibilityFilter` like any other read, so there is still
one answer to "may this viewer see this?". Two costs come with it regardless,
and neither is avoidable by indexing ids only: unpublished prose would live in
a second datastore with its own key and its own dump format, and the index
cannot join the save transaction, so it is a projection that will drift.

Zotero sync used to be listed here as the other candidate. It shipped as a
worker job instead -- one handler, one migration, no new service -- which is
the precedent: the job queue and the worker are where an integration goes
until it demonstrably cannot fit there.

Each is its own change set. Keep them that way — the point of the content
model is that they are additive.
