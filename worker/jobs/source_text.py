"""Reads an HTML copy of a book or article into pages of plain text.

The files are conversions that keep the printed pages apart: each is a
`<section class="page">` with its number in a `<div class="pn">`, and the
heading of the document says what it is. Everything but the words is dropped,
pictures included.

The result is a proposal on the `source_text_import` row. The operator says
which source it belongs to, and the web service creates the pages.
"""

from __future__ import annotations

import json
import logging
import re
from html.parser import HTMLParser
from typing import Any

import pymysql

from worker.config import Config
from worker.db import fetch_one, transaction

LOGGER = logging.getLogger("worker.source_text")

BLOCKS = frozenset({"p", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "li", "tr", "pre"})
CELLS = frozenset({"td", "th"})
# Nothing inside these is text of the page.
SKIPPED = frozenset({"figure", "img", "script", "style", "nav", "svg", "template", "head"})
VOID = frozenset({"img", "br", "hr", "meta", "link", "input", "wbr", "col", "area", "source"})

NOTE_NUMBER = re.compile(r"^[\s\d*†‡,]+$")
# "200 m" or "5km", which a raised 2 or 3 makes an area or a volume.
MEASURE = re.compile(r"\d\s?(?:[kcdm]?m)$")
POWERS = {"2": "²", "3": "³"}
LABEL = re.compile(r"^pages?\s+(.+)$", re.IGNORECASE)
MAX_LABEL = 40


class UnreadableFile(ValueError):
    """The file cannot be imported. The message is shown to the operator."""


def run(
    connection: pymysql.connections.Connection,
    config: Config,
    payload: dict[str, Any],
) -> None:
    import_id = payload.get("importId")
    if not isinstance(import_id, int):
        raise ValueError("payload.importId must be an integer")

    row = fetch_one(
        connection, "SELECT state, document FROM source_text_import WHERE id = %s", (import_id,)
    )
    connection.commit()
    if row is None or row["state"] != "pending" or row["document"] is None:
        LOGGER.info("source text %s is gone or already read, skipping", import_id)
        return

    try:
        proposal = read_html(bytes(row["document"]))
    except UnreadableFile as error:
        _finish(connection, import_id, "failed", error=str(error))
        LOGGER.warning("source text %s could not be read: %s", import_id, error)
        return
    except Exception:
        # As with a Word import: the operator is looking at the page, and a
        # retry would read the same bytes the same way.
        LOGGER.exception("source text %s failed", import_id)
        _finish(
            connection,
            import_id,
            "failed",
            error="The file could not be read. The worker's log says why.",
        )
        return

    _finish(connection, import_id, "ready", proposal=proposal)
    LOGGER.info("source text %s has %s pages", import_id, len(proposal["pages"]))


def _finish(
    connection: pymysql.connections.Connection,
    import_id: int,
    state: str,
    *,
    proposal: dict[str, Any] | None = None,
    error: str | None = None,
) -> None:
    with transaction(connection) as cursor:
        cursor.execute(
            """
            UPDATE source_text_import
               SET state = %s, proposal = %s, page_count = %s, error = %s, document = NULL
             WHERE id = %s AND state = 'pending'
            """,
            (
                state,
                None if proposal is None else json.dumps(proposal, ensure_ascii=False),
                0 if proposal is None else len(proposal["pages"]),
                None if error is None else error[:1000],
                import_id,
            ),
        )


# --- Reading ---------------------------------------------------------------


class _Reader(HTMLParser):
    """Collects paragraphs, and which page and part of the file each is in."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.pages: list[dict[str, Any]] = []
        self.loose: list[str] = []
        self.heading = ""
        self.description = ""
        self.authors = ""
        self.page_title = ""
        self._page: dict[str, Any] | None = None
        # Pages still open, with the depth each began at.
        self._open: list[tuple[dict[str, Any], int]] = []
        self._text: list[str] = []
        self._sup: list[str] | None = None
        self._sup_linked = False
        self._note = False
        self._stack: list[str] = []
        # The depth at which something being passed over began.
        self._skip_from: int | None = None
        self._label_from: int | None = None
        self._labels: list[str] = []
        self._keep = ""

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        named = {name: value or "" for name, value in attrs}
        classes = named.get("class", "").split()
        if tag == "meta" and named.get("name", "").lower() == "author":
            self.authors = named.get("content", "")
        if tag == "br":
            self._add("\n" if self._keep == "meta" else " ")
        if tag in VOID:
            return

        self._stack.append(tag)
        if tag == "title" and self.page_title == "":
            self._keep, self._text = "title", []
            return
        if self._skip_from is not None:
            return
        if tag in SKIPPED and tag != "head":
            self._skip_from = len(self._stack)
            return
        if tag == "section" and "page" in classes:
            self._end_block()
            self._page = {"id": named.get("id", ""), "label": None, "paragraphs": []}
            self._labels = []
            self.pages.append(self._page)
            self._open.append((self._page, len(self._stack)))
        elif tag == "section":
            self._end_block()
        elif tag == "div" and "pn" in classes and self._page is not None:
            self._label_from = len(self._stack)
        elif tag in BLOCKS:
            self._end_block()
            self._note = "note" in classes
            self._keep = {"meta": "meta"}.get(classes[0] if classes else "", "")
            if "about" in classes and self._page is None:
                self._keep = "about"
            if tag == "h1" and self._page is None and self.heading == "":
                self._keep = "h1"
        elif tag == "sup" and not self._note:
            self._sup = []
            self._sup_linked = "a" in self._stack
        elif tag == "a" and self._sup is not None:
            self._sup_linked = True
        elif tag in CELLS and "".join(self._text).strip() != "":
            self._add(" | ")

    def handle_endtag(self, tag: str) -> None:
        if tag in VOID or tag not in self._stack:
            return
        # Tags left open inside this one close with it.
        while self._stack:
            closing = self._stack.pop()
            depth = len(self._stack) + 1
            if self._skip_from is not None and depth <= self._skip_from:
                self._skip_from = None
            elif self._label_from is not None and depth <= self._label_from:
                self._label_from = None
            elif closing == "span" and self._label_from is not None:
                self._labels.append("")
            elif closing == "title":
                self.page_title = _tidy("".join(self._text))
                self._keep, self._text = "", []
            elif closing == "sup":
                self._end_sup()
            elif closing in BLOCKS:
                self._end_block()
            elif closing == "section":
                # A section inside a page is part of it.
                self._end_block()
                if self._open and depth <= self._open[-1][1]:
                    self._open.pop()
                    self._page = self._open[-1][0] if self._open else None
            if closing == tag:
                break

    def handle_data(self, data: str) -> None:
        if self._keep == "title":
            self._text.append(data)
        elif self._skip_from is not None or "head" in self._stack:
            return
        elif self._label_from is not None:
            if self._page is not None and self._page["label"] is None and data.strip():
                match = LABEL.match(_tidy(data))
                # The first thing said is the printed number or that there is
                # none; what follows is the page of the PDF.
                self._page["label"] = match[1][:MAX_LABEL] if match else ""
        elif self._sup is not None:
            self._sup.append(data)
        else:
            self._text.append(data)

    def close(self) -> None:
        super().close()
        self._end_block()

    def _add(self, text: str) -> None:
        if self._skip_from is None and self._label_from is None:
            self._text.append(text)

    def _end_sup(self) -> None:
        # A raised number in the text is a footnote's, and is not a word of the
        # sentence a quotation would be taken from.
        raised = "".join(self._sup or [])
        self._sup = None
        if not NOTE_NUMBER.match(raised):
            self._text.append(raised)
        elif (
            not self._sup_linked
            and raised.strip() in POWERS
            and MEASURE.search("".join(self._text)[-12:])
        ):
            self._text.append(POWERS[raised.strip()])

    def _end_block(self) -> None:
        if self._sup is not None:
            self._end_sup()
        text, self._text = "".join(self._text), []
        keep, self._keep = self._keep, ""
        self._note = False
        if keep == "h1":
            self.heading = _tidy(text)
            return
        if keep == "meta" and self._page is None:
            self.description = "\n".join(_tidy(line) for line in text.split("\n"))
            return
        tidy = _tidy(text)
        if tidy == "" or keep == "about":
            return
        if self._page is not None:
            self._page["paragraphs"].append(tidy)
        else:
            self.loose.append(tidy)


def _tidy(text: str) -> str:
    joined = re.sub(r"\s+", " ", text.replace("\u00ad", "")).strip()
    # Where a note's number was taken out from between a word and a full stop.
    return re.sub(r" (?=[.,;:!?](?:\s|$))", "", joined)


def read_html(contents: bytes) -> dict[str, Any]:
    reader = _Reader()
    reader.feed(_decode(contents))
    reader.close()

    pages = [
        {"label": page["label"] or None, "body": "\n\n".join(page["paragraphs"])}
        for page in reader.pages
        if page["paragraphs"]
    ]
    if not pages and reader.loose:
        # An ordinary web page has no printed pages: one, without a number.
        pages = [{"label": None, "body": "\n\n".join(reader.loose)}]
    if not pages:
        raise UnreadableFile("There is no text in this file.")

    title = reader.heading or reader.page_title
    lines = [line for line in reader.description.split("\n") if line]
    return {
        "source": describe(title, reader.authors, lines),
        "description": "\n".join(lines),
        "pages": pages,
    }


def _decode(contents: bytes) -> str:
    try:
        return contents.decode("utf-8-sig")
    except UnicodeDecodeError:
        declared = re.search(rb"charset=[\"']?([\w-]+)", contents[:2048])
        try:
            return contents.decode(declared[1].decode("ascii") if declared else "cp1252", "replace")
        except LookupError:
            return contents.decode("cp1252", "replace")


# --- What the file says it is ----------------------------------------------

YEAR = re.compile(r"\b(1[89]\d\d|20\d\d)(?:[/–-](?:1[89]\d\d|20\d\d|\d\d))?\b")
PAGES = re.compile(r"\bpp\.\s*([\divxlc]+\s*[–-]\s*[\divxlc]+)", re.IGNORECASE)
JOURNAL = re.compile(r"^(.+?),\s+(?:vol\.\s*)?([\dIVXLC/]+),\s*(?:no\.\s*(\S+)\s*)?[(\d]")
THESIS = re.compile(
    r"\b(ph\.?d\.?|doctoral|master['’]?s?)\s+(thesis|dissertation)\b", re.IGNORECASE
)
PLACE = re.compile(r"^([^:.\d]{2,60}): ([^,.]{3,80}(?:, [^,.\d]{3,40})?), (?:1[89]|20)\d\d")
CONTAINER = re.compile(
    r"\b[Ii]n (?=[^\Wa-z])(.+?)"
    r"(?=, eds?\.| \([^()]*(?:Press|Verlag|Books|Publish|Routledge|Editura)|\. |, pp\.|$)"
)
EDITORS = re.compile(r",? eds?\. (.+?)(?= \(|, pp\.|\.$|$)")
PUBLISHER = re.compile(
    r"\(([^():]*(?:Press|Verlag|Books|Publish|Routledge|Editura)[^():]*?)(?:, \d{4})?\)"
)


def describe(title: str, authors: str, lines: list[str]) -> dict[str, str]:
    """A first guess at the bibliographic record, for the operator to correct.

    What cannot be read off is left empty rather than supposed: an empty year is
    asked about on the review page, and a wrong one is printed in a footnote.
    """
    # The first line repeats the author.
    said = " ".join(line for line in lines[1:] or lines)
    found: dict[str, str] = {"title": title, "type": "book"}

    people = authors or (lines[0] if len(lines) > 1 else "")
    edited = re.match(r"edited by\s+(.+)", people, re.IGNORECASE)
    found["editors" if edited else "authors"] = _names(edited[1] if edited else people)

    isbn = re.search(r"\b97[89][\d-]{10,14}\b", said)
    if isbn:
        found["isbn"] = isbn[0]
    pages = PAGES.search(said)
    if pages:
        found["page"] = re.sub(r"\s", "", pages[1])
    container = CONTAINER.search(said)
    # An ISBN and a page range look like years, and a book about 1989 was not
    # published in it.
    dated = PAGES.sub("", said)
    for other in (isbn and isbn[0], container and container[1]):
        if other:
            dated = dated.replace(other, "")
    year = YEAR.search(dated)
    if year:
        found["issued"] = year[0]

    thesis = THESIS.search(said)
    journal = JOURNAL.match(said)
    if thesis:
        found["type"] = "thesis"
        found["genre"] = f"{_degree(thesis[1])} {thesis[2].lower()}"
        school = re.match(r",\s*([^,\d]+)", said[thesis.end() :])
        if school:
            found["publisher"] = school[1].strip()
    elif container or re.match(r"chapter\b", said, re.I):
        found["type"] = "chapter"
        if container:
            found["containerTitle"] = container[1].strip()
        editors = EDITORS.search(said)
        if editors:
            found["editors"] = _names(editors[1])
        publisher = PUBLISHER.search(said)
        if publisher:
            found["publisher"] = publisher[1].strip()
    elif journal:
        found["type"] = "article-journal"
        found["containerTitle"] = journal[1].strip()
        found["volume"] = journal[2]
        if journal[3]:
            found["issue"] = journal[3]
    else:
        place = PLACE.match(said)
        if place:
            found["publisherPlace"], found["publisher"] = place[1].strip(), place[2].strip()
    return {key: value for key, value in found.items() if value}


def _degree(text: str) -> str:
    return "PhD" if text.lower().startswith(("ph", "doc")) else "Master’s"


PARTICLES = frozenset({"von", "van", "de", "der", "zu", "del", "di", "da"})


# "Popescu, Ion", but not "Ana Popa, Ion Pop".
FAMILY_FIRST = re.compile(r"[^\s,]+,\s*[^,]+")


def _people(people: str) -> list[str]:
    """Who is named, each as written."""
    found: list[str] = []
    for part in re.split(r"\s*;\s*", people.strip()):
        if FAMILY_FIRST.fullmatch(part) and not re.search(r"\sand\s", part):
            found.append(re.sub(r"\s+", " ", part))
        else:
            found.extend(re.split(r",\s*(?:and\s+)?|\s+and\s+", part))
    return found


def _names(people: str) -> str:
    """One "Family, Given" to a line, which is what the source form takes."""
    lines = []
    for person in _people(people):
        # Written family name first already, so it is one person and not two.
        if "," in person:
            lines.append(person)
            continue
        words = person.split()
        # "Joachim von Puttkamer": the particle goes with the family name.
        family = next(
            (at for at, word in enumerate(words) if at > 0 and word in PARTICLES), len(words) - 1
        )
        if len(words) > 1:
            lines.append(f"{' '.join(words[family:])}, {' '.join(words[:family])}")
        elif words:
            lines.append(words[0])
    return "\n".join(lines)
