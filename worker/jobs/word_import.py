"""Reads a Word document into pieces for the operator to review.

Pandoc turns the file into its own document tree; this walks the tree, cuts it
into one piece per chapter and numbered section, and writes each as the
Markdown the application stores. Nothing is created here. The result is a
proposal on the `word_import` row, and the web service creates the pieces once
the operator has confirmed them.

Two things in a draft need a decision only its author can make: a quotation
with no citation, and a note to self in square brackets. Each is left in the
Markdown as a slot between private-use characters, which cannot occur in a real
document because they are removed from the text on the way in:

    S <n> E                  after a quotation: may become a "source needed" mark
    S <n> T <text> E         a bracketed note: may become a "come back" mark

`fillSlots` in src/content/word-import.ts is the other half.
"""

from __future__ import annotations

import json
import logging
import re
import subprocess
import tempfile
import zipfile
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pymysql

from worker.config import Config
from worker.db import fetch_one, transaction

LOGGER = logging.getLogger("worker.word_import")

PANDOC_TIMEOUT_SECONDS = 180

# A .docx is a zip. A few kilobytes can unpack to gigabytes, and Pandoc would
# try to hold all of it.
MAX_UNPACKED_BYTES = 300 * 1024 * 1024

SLOT_START = "\ue000"
SLOT_END = "\ue001"
SLOT_TEXT = "\ue002"
# Stands in for a link or a footnote while a paragraph is being read, so that
# brackets and quotation marks inside one are not taken for the paragraph's.
HELD = "\ue003"
PRIVATE_USE = re.compile("[\ue000-\uf8ff]")

# Words between quotation marks. Shorter than the first is a term or a title;
# at the second and above it is a quotation somebody will ask the source of.
SHORT_QUOTE_WORDS = 6
LONG_QUOTE_WORDS = 20
NOTE_WORDS = 3
# The longest private note the application stores.
MAX_NOTE_LENGTH = 2000

Node = dict[str, Any]


class UnreadableDocument(ValueError):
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
        connection, "SELECT state, document FROM word_import WHERE id = %s", (import_id,)
    )
    connection.commit()
    if row is None or row["state"] != "pending" or row["document"] is None:
        LOGGER.info("word import %s is gone or already read, skipping", import_id)
        return

    try:
        proposal = propose(read_document(bytes(row["document"])))
    except UnreadableDocument as error:
        _finish(connection, import_id, "failed", error=str(error))
        LOGGER.warning("word import %s could not be read: %s", import_id, error)
        return
    except Exception:
        # The operator is waiting on a page, and a retry reads the same bytes
        # the same way. Said there, and logged in full here.
        LOGGER.exception("word import %s failed", import_id)
        _finish(
            connection,
            import_id,
            "failed",
            error="The document could not be read. The worker's log says why.",
        )
        return

    _finish(connection, import_id, "ready", proposal=proposal)
    LOGGER.info("word import %s proposes %s pieces", import_id, len(proposal["pieces"]))


def _finish(
    connection: pymysql.connections.Connection,
    import_id: int,
    state: str,
    *,
    proposal: dict[str, Any] | None = None,
    error: str | None = None,
) -> None:
    with transaction(connection) as cursor:
        # `state = 'pending'` because the operator may have thrown it away, or
        # a second worker may have been given the job after a restart.
        cursor.execute(
            """
            UPDATE word_import
               SET state = %s, proposal = %s, error = %s, document = NULL
             WHERE id = %s AND state = 'pending'
            """,
            (
                state,
                None if proposal is None else json.dumps(proposal, ensure_ascii=False),
                None if error is None else error[:1000],
                import_id,
            ),
        )


# --- From Word to Pandoc's tree --------------------------------------------


def read_document(contents: bytes) -> list[Node]:
    with tempfile.TemporaryDirectory(prefix="dsp-word-") as workspace:
        source = Path(workspace) / "document.docx"
        source.write_bytes(contents)
        _check_archive(source)

        completed = subprocess.run(  # noqa: S603 - fixed argv, no shell
            # --sandbox: a document may name files and addresses, and Pandoc
            # must open none of them.
            ["pandoc", "--sandbox", "--from=docx", "--to=json", str(source)],  # noqa: S607
            capture_output=True,
            timeout=PANDOC_TIMEOUT_SECONDS,
            check=False,
        )
    if completed.returncode != 0:
        log = completed.stderr.decode("utf-8", "replace").strip()
        raise UnreadableDocument(f"This Word file could not be read: {log[:500]}")

    blocks = json.loads(completed.stdout)["blocks"]
    if not isinstance(blocks, list):
        raise UnreadableDocument("This Word file could not be read.")
    return blocks


def _check_archive(source: Path) -> None:
    try:
        with zipfile.ZipFile(source) as archive:
            entries = archive.infolist()
    except zipfile.BadZipFile as error:
        raise UnreadableDocument(
            "This is not a .docx file. Open it in Word and save it as a Word Document (.docx)."
        ) from error
    if not any(entry.filename == "word/document.xml" for entry in entries):
        raise UnreadableDocument("This file has no Word document inside it.")
    if sum(entry.file_size for entry in entries) > MAX_UNPACKED_BYTES:
        raise UnreadableDocument("This Word file is too large once unpacked.")


# --- Inline text -----------------------------------------------------------


def plain(node: Any) -> str:
    """The words of any part of the tree, without formatting or footnotes."""
    if isinstance(node, list):
        return "".join(plain(child) for child in node)
    if not isinstance(node, dict):
        return ""
    kind = node.get("t")
    if kind in ("Str", "Code", "Math"):
        content = node["c"]
        return PRIVATE_USE.sub("", content if isinstance(content, str) else content[1])
    if kind in ("Space", "SoftBreak", "LineBreak"):
        return " "
    if kind == "Note":
        return ""
    if kind == "Quoted":
        left, right = ("‘", "’") if node["c"][0]["t"] == "SingleQuote" else ("“", "”")
        return left + plain(node["c"][1]) + right
    if kind in ("Link", "Image", "Span", "Cite"):
        return plain(node["c"][1])
    text = plain(node.get("c"))
    # Two paragraphs side by side are not one word.
    return f"{text} " if kind in ("Para", "Plain", "Header") else text


def count_words(text: str) -> int:
    return sum(1 for word in text.split() if any(char.isalnum() for char in word))


# Only what would change the text's meaning. Everything escaped here is a
# backslash the author sees in the plain view.
ESCAPES = re.compile(r"[\\`*]|(?<!\w)_|_(?!\w)|~(?=~)")


def escape(text: str) -> str:
    return ESCAPES.sub(lambda match: "\\" + match.group(), text)


def escape_edges(line: str) -> str:
    """Keeps a paragraph that begins "1." or "#" from becoming a list or heading."""
    line = re.sub(r"(?m)^(\d{1,9})([.)])(?=\s|$)", r"\1\\\2", line)
    return re.sub(r"(?m)^(#{1,6}|[-+>]|={2,}|-{2,})(?=\s|$)", r"\\\1", line)


class Inlines:
    """Writes one paragraph, holding links and footnotes aside until the end."""

    def __init__(self) -> None:
        self.held: list[str] = []
        self.notes: set[int] = set()

    def hold(self, text: str, *, note: bool = False) -> str:
        self.held.append(text)
        if note:
            self.notes.add(len(self.held) - 1)
        return f"{HELD}{len(self.held) - 1}{HELD}"

    def release(self, text: str) -> str:
        return re.sub(f"{HELD}(\\d+){HELD}", lambda match: self.held[int(match.group(1))], text)

    def write(self, nodes: list[Node]) -> str:
        return "".join(self._write_one(node) for node in merge(nodes))

    def _write_one(self, node: Node) -> str:
        kind = node["t"]
        content = node.get("c")
        if kind == "Str":
            return escape(PRIVATE_USE.sub("", content))
        if kind in ("Space", "SoftBreak"):
            return " "
        if kind == "LineBreak":
            return "  \n"
        if kind == "Emph":
            return self._wrap("*", content)
        if kind == "Strong":
            return self._wrap("**", content)
        if kind == "Quoted":
            left, right = ("‘", "’") if content[0]["t"] == "SingleQuote" else ("“", "”")
            return left + self.write(content[1]) + right
        if kind == "Note":
            return self.hold(write_note(content), note=True)
        if kind == "Link":
            label = self.write(content[1])
            url = content[2][0]
            if not re.match(r"https?://[^\s()<>]+$", url):
                return label
            return self.hold(f"[{label}]({url})")
        if kind == "Image":
            return ""
        if kind in ("Code", "Math"):
            return escape(PRIVATE_USE.sub("", content[1]))
        if kind in ("Span", "Cite"):
            return self.write(content[1])
        if kind == "RawInline":
            return ""
        # Underline, small capitals, superscript and the like have no form
        # here. The words stay.
        return self.write(content) if isinstance(content, list) else ""

    def _wrap(self, marks: str, nodes: list[Node]) -> str:
        inner = self.write(nodes)
        words = inner.strip()
        if words == "":
            return inner
        # "** word**" is not bold. Word often leaves the space inside.
        before = inner[: len(inner) - len(inner.lstrip())]
        after = inner[len(inner.rstrip()) :]
        return f"{before}{marks}{words}{marks}{after}"


def merge(nodes: list[Node]) -> list[Node]:
    """Joins neighbours with the same formatting, which Word splits at every edit."""
    merged: list[Node] = []
    for node in nodes:
        last = merged[-1] if merged else None
        if last is not None and node["t"] in ("Emph", "Strong") and last["t"] == node["t"]:
            merged[-1] = {"t": node["t"], "c": [*last["c"], *node["c"]]}
        else:
            merged.append(node)
    return merged


def write_note(blocks: list[Node]) -> str:
    """A footnote, its wording unchanged, as a note in the author's own words."""
    inlines = Inlines()
    text = " ".join(passages(blocks, inlines))
    # An unmatched bracket would end the note early or never.
    if not balanced(text):
        text = re.sub(r"[\[\]]", lambda match: "\\" + match.group(), text)
    return f"^[{inlines.release(guard(text))}]"


def passages(blocks: list[Node], inlines: Inlines) -> list[str]:
    """The text of each block, for a place that holds running text and no blocks."""
    parts: list[str] = []
    for block in flatten(blocks):
        kind = block["t"]
        content = block.get("c")
        if kind in ("Para", "Plain"):
            parts.append(inlines.write(content).strip())
        elif kind == "Header":
            parts.append(inlines.write(content[2]).strip())
        elif kind in ("BulletList", "OrderedList"):
            items = content if kind == "BulletList" else content[1]
            parts.append("; ".join(in_a_row(items, inlines)))
        elif kind == "DefinitionList":
            for term, meanings in content:
                parts.append(inlines.write(term).strip())
                parts += in_a_row(meanings, inlines)
        elif kind == "Table":
            for row in table_rows(content):
                parts.append("; ".join(in_a_row([cell[4] for cell in row[1]], inlines)))
        elif kind == "CodeBlock":
            parts.append(inlines.write([{"t": "Str", "c": content[1]}]).strip())
    return [part for part in parts if part]


def in_a_row(items: list[list[Node]], inlines: Inlines) -> list[str]:
    written = [" ".join(passages(item, inlines)) for item in items]
    return [text for text in written if text]


def table_rows(content: list[Any]) -> list[Any]:
    _attributes, _caption, _columns, head, bodies, foot = content
    rows = list(head[1])
    for body in bodies:
        rows += [*body[2], *body[3]]
    return [*rows, *foot[1]]


def balanced(text: str) -> bool:
    depth = 0
    for char in text:
        depth += (char == "[") - (char == "]")
        if depth < 0:
            return False
    return depth == 0


def guard(text: str) -> str:
    """Brackets that would otherwise read as this application's own syntax."""
    return text.replace("[[", "[\\[").replace("](", "]\\(").replace("^[", "\\^[")


def flatten(blocks: list[Node]) -> list[Node]:
    """Paragraphs inside wrappers that mean nothing here."""
    out: list[Node] = []
    for block in blocks:
        if block["t"] == "Div":
            out.extend(flatten(block["c"][1]))
        elif block["t"] == "BlockQuote":
            out.extend(flatten(block["c"]))
        elif block["t"] == "LineBlock":
            lines = [node for line in block["c"] for node in [*line, {"t": "LineBreak"}]]
            out.append({"t": "Para", "c": lines})
        else:
            out.append(block)
    return out


# --- Quotations and bracketed notes ----------------------------------------

STRAIGHT = re.compile(r'"[^"]+"')
BRACKETED = re.compile(r"\[[^\[\]]+\]")
OPENS_QUOTE = re.compile(r"^[\s*]*[“„«\"]")
# A citation right behind a quotation: a footnote before the sentence is over,
# or a parenthesis with a number in it.
CITED_AFTER = re.compile(
    rf"^(?:[^.!?{HELD}]*[.!?,;:]?[*\s]*{HELD}(\d+){HELD}|\s*\([^()]*\d[^()]*\))"
)


# “English”, „Romanian” (closed the German way too, “), and «guillemets».
CURLY_MARKS = re.compile(r"[„“”«»]")
# What an opening mark follows, looking past the asterisks of any emphasis.
BEFORE_OPENING = re.compile(r"(?:^|[\s(\[„“«‘—–-])\**$")
AFTER_CLOSING = re.compile(r"\**(?:$|[\s.…,;:!?)\]" + HELD + "])")
# “... and then” begins in the middle of a sentence, and ends in a mark of its own.
STARTS_MID_SENTENCE = re.compile(r"\**\s?(?:…|\.\s?\.)[^„“”]*”")
ANYTHING = re.compile(r".+", re.DOTALL)


def curly_quotes(text: str) -> list[re.Match[str]]:
    """The outermost quotations in curly marks.

    One inside another belongs to it. The mark “ opens an English quotation and
    closes a German one, so there the spaces around it decide.
    """
    spans: list[tuple[int, int]] = []
    opened: list[tuple[str, int]] = []
    for found in CURLY_MARKS.finditer(text):
        mark, at = found.group(), found.start()
        if mark == "“" and any(opener == "„" for opener, _ in opened):
            # A dash comes before either: „and then—“ he said.
            closes = (
                BEFORE_OPENING.search(text[max(at - 20, 0) : at]) is None
                or AFTER_CLOSING.match(text, at + 1) is not None
                and (
                    STARTS_MID_SENTENCE.match(text, at + 1) is None
                    # The closing mark ahead belongs to the quotation around both.
                    or any(opener == "“" for opener, _ in opened)
                )
            )
        else:
            closes = mark in "”»"
        if not closes:
            opened.append((mark, at))
            continue
        openers = {"”": "„“", "“": "„", "»": "«"}[mark]
        matching = [index for index, (opener, _) in enumerate(opened) if opener in openers]
        if matching:
            spans.append((opened[matching[-1]][1], at + 1))
            # Anything opened since was never closed.
            del opened[matching[-1] :]
    whole: list[re.Match[str]] = []
    for start, end in sorted(spans):
        match = ANYTHING.fullmatch(text, start, end)
        if match is not None and (not whole or start >= whole[-1].end()):
            whole.append(match)
    return whole


class Slots:
    """The decisions found in one piece, in the order they stand."""

    def __init__(self) -> None:
        self.found: list[dict[str, Any]] = []

    def add(self, kind: str, text: str, ticked: bool) -> int:
        self.found.append({"kind": kind, "text": text, "ticked": ticked})
        return len(self.found) - 1

    def mark(self, text: str, inlines: Inlines, *, quotations: bool = True) -> str:
        brackets = [
            match
            for match in BRACKETED.finditer(text)
            if count_words(match.group()) >= NOTE_WORDS
            and len(match.group()) <= MAX_NOTE_LENGTH
            and HELD not in match.group()
        ]
        quotes = curly_quotes(text)
        # Straight marks do not say which way they face. An odd number means
        # one is not a quotation mark, and every pair after it would be wrong.
        if text.count('"') % 2 == 0:
            quotes += STRAIGHT.finditer(text)

        def within(inner: re.Match[str], outer: re.Match[str]) -> bool:
            return outer.start() < inner.start() and inner.end() < outer.end()

        # "[names several]" inside a quotation is the author's insertion, not a
        # note; a quotation inside a note belongs to the note.
        notes = [b for b in brackets if not any(within(b, q) for q in quotes)]
        quotes = [q for q in quotes if not any(within(q, b) for b in notes)]

        edits: list[tuple[int, int, Callable[[], str]]] = []
        for note in notes:
            # With „ and “ in one paragraph, where a quotation ends can be a guess.
            # A reminder takes words out of the text, so there the author says.
            around = CURLY_MARKS.search(text, 0, note.start()), CURLY_MARKS.search(text, note.end())
            sure = "„" not in text or not all(around)
            edits.append((note.start(), note.end(), self._note(note.group(), sure)))
        for quote in quotes if quotations else []:
            words = count_words(quote.group())
            if words < SHORT_QUOTE_WORDS or self._cited(quote, text, inlines):
                continue
            # Marks that do not pair up can leave one ending inside a note.
            if any(note.start() < quote.end() < note.end() for note in notes):
                continue
            edits.append(
                (quote.end(), quote.end(), self._quote(quote.group(), words >= LONG_QUOTE_WORDS))
            )

        written = ""
        position = 0
        for start, end, make in sorted(edits, key=lambda edit: edit[:2]):
            written += text[position:start] + make()
            position = end
        return written + text[position:]

    def _note(self, text: str, ticked: bool) -> Callable[[], str]:
        def make() -> str:
            index = self.add("note", tidy(text[1:-1]), ticked)
            return f"{SLOT_START}{index}{SLOT_TEXT}{text}{SLOT_END}"

        return make

    def _quote(self, text: str, ticked: bool) -> Callable[[], str]:
        def make() -> str:
            return f"{SLOT_START}{self.add('quote', tidy(text), ticked)}{SLOT_END}"

        return make

    @staticmethod
    def _cited(quote: re.Match[str], text: str, inlines: Inlines) -> bool:
        inside = re.findall(f"{HELD}(\\d+){HELD}", quote.group())
        after = CITED_AFTER.match(text[quote.end() :])
        if after is not None and after.group(1) is None:
            return True
        held = inside + ([after.group(1)] if after is not None else [])
        return any(int(index) in inlines.notes for index in held)


def tidy(text: str) -> str:
    """Text for a list on the review page: no formatting, one line."""
    text = re.sub(f"{HELD}\\d+{HELD}", "", text)
    return re.sub(r"\s+", " ", re.sub(r"\\(?=[^\w\s])|\*", "", text)).strip()


# --- Blocks ----------------------------------------------------------------


class Writer:
    """Turns one piece's blocks into Markdown."""

    def __init__(self, base_level: int) -> None:
        self.base_level = base_level
        self.slots = Slots()

    def write(self, blocks: list[Node]) -> str:
        parts = [self._block(block) for block in blocks]
        return "\n\n".join(part for part in parts if part.strip() != "")

    def _paragraph(self, nodes: list[Node], *, mark: bool = True) -> str:
        inlines = Inlines()
        text = inlines.write(nodes).strip()
        if mark:
            text = self.slots.mark(text, inlines)
        return inlines.release(guard(escape_edges(text)))

    def _block(self, block: Node) -> str:
        kind = block["t"]
        content = block.get("c")
        if kind in ("Para", "Plain"):
            return self._paragraph(content)
        if kind == "Header":
            # The page prints the piece's own title, so its headings start one
            # below.
            level = min(max(content[0] - self.base_level + 1, 2), 6)
            text = Inlines()
            words = re.sub(r"\s+", " ", text.write(unbold(content[2]))).strip()
            return "" if words == "" else f"{'#' * level} {text.release(guard(words))}"
        if kind == "BlockQuote":
            return self._quotation(content)
        if kind in ("BulletList", "OrderedList"):
            return self._list(kind, content)
        if kind == "Table":
            return self._table(content)
        if kind == "Div":
            return self.write(content[1])
        if kind == "LineBlock":
            return self.write(flatten([block]))
        if kind == "DefinitionList":
            return self.write(
                [
                    entry
                    for term, meanings in content
                    for entry in [{"t": "Para", "c": term}, *(b for m in meanings for b in m)]
                ]
            )
        if kind == "CodeBlock":
            return self._paragraph([{"t": "Str", "c": content[1]}])
        # A horizontal rule separates parts of a file, and here those are pieces.
        return ""

    def _quotation(self, blocks: list[Node]) -> str:
        """An indented passage. Word does not say whether it is a quotation."""
        inner = flatten(blocks)
        if any(block["t"] not in ("Para", "Plain") for block in inner):
            return self.write(inner)

        inlines = Inlines()
        paragraphs = [inlines.write(block["c"]).strip() for block in inner]
        paragraphs = [text for text in paragraphs if text != ""]
        if not paragraphs:
            return ""
        whole = " ".join(paragraphs)
        words = count_words(tidy(whole))
        cited = bool(inlines.notes) or re.search(r"\([^()]*\d[^()]*\)\W*$", whole) is not None
        marked = OPENS_QUOTE.match(whole) is not None
        paragraphs = [self.slots.mark(text, inlines, quotations=False) for text in paragraphs]
        if words >= SHORT_QUOTE_WORDS and not cited:
            # Without quotation marks it may be an indented paragraph of the
            # author's own, so it is listed and left for them to tick.
            index = self.slots.add(
                "quote" if marked else "indented",
                tidy(whole),
                marked and words >= LONG_QUOTE_WORDS,
            )
            paragraphs[-1] += f"{SLOT_START}{index}{SLOT_END}"
        return "\n>\n".join(
            "> " + inlines.release(guard(escape_edges(text))).replace("\n", "\n> ")
            for text in paragraphs
        )

    def _list(self, kind: str, content: Any) -> str:
        items = content if kind == "BulletList" else content[1]
        number = 1 if kind == "BulletList" else content[0][0]
        written: list[str] = []
        loose = False
        for item in items:
            marker = "- " if kind == "BulletList" else f"{number}. "
            number += 1
            # Word indents what is in a list, and Pandoc reads the indent as a
            # quotation.
            body = self.write(flatten(item))
            loose = loose or "\n\n" in re.sub(r"\n\n(?=- |\d+\. )", "\n", body)
            lines = body.split("\n")
            indent = " " * len(marker)
            written.append(
                "\n".join(
                    [marker + lines[0], *(indent + line if line else "" for line in lines[1:])]
                )
            )
        return ("\n\n" if loose else "\n").join(written)

    def _table(self, content: list[Any]) -> str:
        caption, columns = content[1], content[2]
        cells = [[self._cell(cell) for cell in row[1]] for row in table_rows(content)]
        width = max([len(columns), *(len(row) for row in cells)], default=0)
        if width == 0:
            return ""
        lines = ["| " + " | ".join(row + [""] * (width - len(row))) + " |" for row in cells]
        # Exactly one heading row, which is what this kind of table has. Word
        # marks none of them, or every one.
        lines.insert(1, "| " + " | ".join(["---"] * width) + " |")
        words = self._paragraph([node for block in flatten(caption[1]) for node in block["c"]])
        return "\n".join(lines) + (f"\n\n{words}" if words else "")

    def _cell(self, cell: list[Any]) -> str:
        inlines = Inlines()
        text = inlines.release(guard("; ".join(passages(cell[4], inlines))))
        return re.sub(r"\s+", " ", text.replace("|", "\\|"))


def unbold(nodes: list[Node]) -> list[Node]:
    """A heading is already set apart; bold inside it is Word's doing."""
    out: list[Node] = []
    for node in nodes:
        out.extend(unbold(node["c"]) if node["t"] == "Strong" else [node])
    return out


# --- Pieces ----------------------------------------------------------------

NUMBERED = re.compile(r"^(\d{1,2}(?:\.\d{1,2})+)\.?\s")
CHAPTER = re.compile(r"^(chapter|part)\s+(\d{1,2}|[ivxlc]+)\b", re.IGNORECASE)
APPENDIX = re.compile(r"^appendix\b", re.IGNORECASE)
SOURCE_GUIDE = re.compile(r"\b(source|research) guide\b", re.IGNORECASE)
FRONT = re.compile(
    r"^(abstract|acknowledge?ments?|dedication|preface|foreword|note on trans\w+|"
    r"(list of )?abbreviations)\b",
    re.IGNORECASE,
)
NUMBER = r"(\d{1,3}(?:,\d{3})+|\d{3,6})"
LENGTH = re.compile(rf"{NUMBER}(?:\s*[-–—]\s*{NUMBER})?\s*words")
LENGTH_IN_TITLE = re.compile(rf"\s*\([^()]*?{LENGTH.pattern}[^()]*\)", re.IGNORECASE)
MAX_TITLE = 500


def propose(blocks: list[Node]) -> dict[str, Any]:
    blocks = [as_heading(block) for block in blocks]
    numbered = any(
        block["t"] == "Header" and NUMBERED.match(plain(block["c"][2]).strip()) for block in blocks
    )

    groups: list[tuple[Node | None, int, list[Node]]] = [(None, 1, [])]
    in_guide = False
    for block in blocks:
        depth = starts_piece(block, numbered, in_guide)
        if depth is None:
            groups[-1][2].append(block)
            continue
        in_guide = SOURCE_GUIDE.search(plain(block["c"][2])) is not None
        groups.append((block, depth, []))

    pieces = [
        piece
        for heading, depth, content in groups
        if heading is not None or plain(content).strip() != ""
        for piece in [make_piece(heading, depth, content)]
    ]
    # Everything under a heading that only gathers other pieces is there
    # already.
    words = count_words(" ".join(plain(block) for block in blocks))
    return {
        "pieces": pieces,
        "documentWords": words,
        "images": len(find_nodes(blocks, "Image")),
        "footnotes": len(find_nodes(blocks, "Note")),
    }


def as_heading(block: Node) -> Node:
    """A chapter title typed in bold instead of given a heading style."""
    if block["t"] != "Para":
        return block
    nodes = [node for node in block["c"] if node["t"] not in ("Space", "LineBreak", "SoftBreak")]
    title = plain(block["c"]).strip()
    bold = bool(nodes) and all(node["t"] == "Strong" for node in nodes)
    if bold and len(title) < 250 and CHAPTER.match(title):
        return {"t": "Header", "c": [1, ["", [], []], block["c"]]}
    return block


def starts_piece(block: Node, numbered: bool, in_guide: bool) -> int | None:
    """How deep in the outline a piece starting here would sit, or None."""
    if block["t"] != "Header":
        return None
    level = block["c"][0]
    title = plain(block["c"][2]).strip()
    if title == "":
        return None
    if level == 1 or APPENDIX.match(title) or SOURCE_GUIDE.search(title):
        return 0
    if in_guide:
        return None
    number = NUMBERED.match(title)
    if number is not None:
        # The number says where it belongs, whatever style it was given.
        depth = number.group(1).count(".")
        return depth if depth == 1 else None
    return 1 if level == 2 and not numbered else None


def make_piece(heading: Node | None, depth: int, content: list[Node]) -> dict[str, Any]:
    title = "Opening pages" if heading is None else plain(heading["c"][2]).strip()
    title = re.sub(r"\s+", " ", title)
    target = LENGTH.search(title)
    shown = LENGTH_IN_TITLE.sub("", title).strip() or title
    if target is None and content:
        first = plain(content[0]).strip()
        if len(first) < 80 and re.match(r"(estimated |target )?length\b", first, re.IGNORECASE):
            target = LENGTH.search(first)

    level = 1 if heading is None else heading["c"][0]
    if NUMBERED.match(title):
        level = min(level, depth + 1)
    writer = Writer(level)
    body = writer.write(content)
    if heading is not None:
        body = with_title_notes(body, content, find_nodes(heading["c"][2], "Note"))

    if SOURCE_GUIDE.search(title):
        place = "outside"
    elif title.lower() == "appendices" and body == "":
        place = "skip"
    else:
        place = "chapter" if depth == 0 else "section"

    role = "body"
    if APPENDIX.match(title):
        role = "appendix"
    elif FRONT.match(title):
        role = "front_matter"

    return {
        "title": shown[:MAX_TITLE],
        "place": place,
        "role": role,
        "body": body,
        "words": count_words(" ".join(plain(block) for block in content)),
        "titleWords": 0 if heading is None else count_words(title),
        "targetLow": number_from(target, 1),
        "targetHigh": number_from(target, 2) or number_from(target, 1),
        "slots": writer.slots.found,
    }


def with_title_notes(body: str, content: list[Node], notes: list[Node]) -> str:
    """A title is plain text, so its footnotes go to the first paragraph's end."""
    if not notes:
        return body
    written = "".join(write_note(note["c"]) for note in notes)
    first, separator, rest = body.partition("\n\n")
    if first and content[0]["t"] == "Para" and plain(content[0]).strip():
        return first + written + separator + rest
    return f"{written}\n\n{body}".strip()


def number_from(match: re.Match[str] | None, group: int) -> int | None:
    if match is None or match.group(group) is None:
        return None
    return int(match.group(group).replace(",", ""))


def find_nodes(node: Any, kind: str) -> list[Node]:
    if isinstance(node, list):
        return [found for child in node for found in find_nodes(child, kind)]
    if not isinstance(node, dict):
        return []
    return ([node] if node.get("t") == kind else []) + find_nodes(node.get("c"), kind)
