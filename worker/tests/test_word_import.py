"""Reading a Word document into pieces.

The documents here are invented, and are built with Pandoc from Markdown so
that what is being read is visible in the test.
"""

from __future__ import annotations

import io
import re
import shutil
import subprocess
import zipfile
from pathlib import Path
from typing import Any

import pytest

from worker.jobs import word_import
from worker.jobs.word_import import UnreadableDocument, propose, read_document, write_note

pytestmark = pytest.mark.skipif(shutil.which("pandoc") is None, reason="pandoc is not installed")

LONG = " ".join(["word"] * 25)


def proposal_of(markdown: str, tmp_path: Path) -> dict[str, Any]:
    target = tmp_path / "sample.docx"
    subprocess.run(  # noqa: S603
        ["pandoc", "--from=markdown-smart", "--to=docx", "-o", str(target)],  # noqa: S607
        input=markdown.encode(),
        check=True,
    )
    return propose(read_document(target.read_bytes()))


def without_slots(body: str) -> str:
    return re.sub("\ue000\\d+(?:\ue002([^\ue001]*))?\ue001", r"\1", body)


class TestPieces:
    def test_one_piece_per_chapter_and_numbered_section(self, tmp_path: Path) -> None:
        proposal = proposal_of(
            "# Chapter 1 – A Start (1,000–2,000 words)\n\n## 1.1 First\n\nText.\n\n"
            "### A heading inside\n\nMore.\n\n#### 1.2 Second, in the wrong style\n\nAgain.\n\n"
            "##### Below it\n\nLast.\n\n## Not numbered\n\nStays in 1.2.\n",
            tmp_path,
        )
        pieces = proposal["pieces"]
        assert [(piece["title"], piece["place"]) for piece in pieces] == [
            ("Chapter 1 – A Start", "chapter"),
            ("1.1 First", "section"),
            ("1.2 Second, in the wrong style", "section"),
        ]
        assert (pieces[0]["targetLow"], pieces[0]["targetHigh"]) == (1000, 2000)
        assert pieces[1]["body"] == "Text.\n\n## A heading inside\n\nMore."
        assert "## Not numbered\n\nStays in 1.2." in pieces[2]["body"]

    def test_second_level_headings_are_pieces_where_none_is_numbered(self, tmp_path: Path) -> None:
        pieces = proposal_of("# One\n\n## Alpha\n\nA.\n\n## Beta\n\nB.\n", tmp_path)["pieces"]
        assert [piece["title"] for piece in pieces] == ["One", "Alpha", "Beta"]

    def test_a_chapter_title_typed_in_bold_still_starts_a_chapter(self, tmp_path: Path) -> None:
        pieces = proposal_of(
            "# Chapter 1\n\nText.\n\n**Chapter 2 – Bold**\n\nEstimated length: 900 words\n\n"
            "**Chapter 3** is only mentioned here.\n",
            tmp_path,
        )["pieces"]
        assert [piece["title"] for piece in pieces] == ["Chapter 1", "Chapter 2 – Bold"]
        assert pieces[1]["targetHigh"] == 900

    def test_text_before_the_first_heading_is_not_lost(self, tmp_path: Path) -> None:
        pieces = proposal_of("Before anything.\n\n# One\n\nText.\n", tmp_path)["pieces"]
        assert (pieces[0]["title"], pieces[0]["body"]) == ("Opening pages", "Before anything.")

    def test_appendices_and_a_source_guide(self, tmp_path: Path) -> None:
        pieces = proposal_of(
            "# 1. Body\n\nText.\n\n# Appendices\n\n## Appendix A: Dates\n\nA.\n\n"
            "## Source Guide\n\nWhere to look.\n\n## I. Archives\n\nHere.\n\n"
            "### 1.1 Numbered in the guide\n\nThere.\n",
            tmp_path,
        )["pieces"]
        assert [(p["title"], p["place"], p["role"]) for p in pieces[1:]] == [
            ("Appendices", "skip", "body"),
            ("Appendix A: Dates", "chapter", "appendix"),
            ("Source Guide", "outside", "body"),
        ]
        assert "Archives" in pieces[3]["body"] and "There." in pieces[3]["body"]

    def test_every_word_is_in_a_piece(self, tmp_path: Path) -> None:
        proposal = proposal_of(
            "Lead.\n\n# One two\n\nA *b* c.\n\n- d\n- e f\n\n| g | h |\n|---|---|\n| i | j k |\n\n"
            "> l m n\n\n## 1.1 Three\n\n1. o\n2. p\n",
            tmp_path,
        )
        counted = sum(piece["words"] + piece["titleWords"] for piece in proposal["pieces"])
        assert counted == proposal["documentWords"] == 21


class TestText:
    def test_formatting_lists_tables_and_links(self, tmp_path: Path) -> None:
        body = proposal_of(
            "Plain *slanted* **heavy** and [a page](https://example.org/x).\n\n"
            "3. three\n4. four\n\n- one\n\n    - nested\n\n| A | B |\n|---|---|\n| 1 | x\\|y |\n",
            tmp_path,
        )["pieces"][0]["body"]
        assert "Plain *slanted* **heavy** and [a page](https://example.org/x)." in body
        assert "3. three\n4. four" in body
        assert "- one" in body and "  - nested" in body
        assert "| A | B |\n| --- | --- |\n| 1 | x\\|y |" in body

    def test_a_footnote_keeps_its_wording_and_a_link_that_is_not_one_does_not_run(
        self, tmp_path: Path
    ) -> None:
        body = proposal_of(
            "Text.[^1] [press](javascript:alert)\n\n[^1]: See *Box* 4 \\[unsorted, \\[sic\\]\\].\n",
            tmp_path,
        )["pieces"][0]["body"]
        assert "Text.^[See *Box* 4 [unsorted, [sic]].]" in body
        assert "javascript" not in body

    @pytest.mark.parametrize(
        ("written", "stored"),
        [
            ("5 \\* 3 and a_b and \\_x", "5 \\* 3 and a_b and \\_x"),
            ("1989\\. A year", "1989\\. A year"),
            ("\\# not a heading", "\\# not a heading"),
            ("\\[\\[person:x\\]\\]", "[\\[person:x]]"),
            ("\\[a\\](b)", "[a]\\(b)"),
        ],
    )
    def test_text_that_would_read_as_formatting_is_kept_as_text(
        self, written: str, stored: str, tmp_path: Path
    ) -> None:
        assert proposal_of(written, tmp_path)["pieces"][0]["body"] == stored


class TestDecisions:
    def slots(self, markdown: str, tmp_path: Path) -> list[tuple[str, bool]]:
        found = proposal_of(markdown, tmp_path)["pieces"][0]["slots"]
        return [(slot["kind"], slot["ticked"]) for slot in found]

    def test_a_long_quotation_without_a_citation_is_ticked(self, tmp_path: Path) -> None:
        assert self.slots(f'He wrote "{LONG}" that day.', tmp_path) == [("quote", True)]
        assert self.slots(f"He wrote “{LONG}” that day.", tmp_path) == [("quote", True)]

    def test_a_short_one_is_listed_and_a_term_is_not(self, tmp_path: Path) -> None:
        text = 'The "Velvet" case: "we will not go back to that".'
        assert self.slots(text, tmp_path) == [("quote", False)]

    @pytest.mark.parametrize(
        "text",
        [f'"{LONG}."[^1]', f'"{LONG}," he said.[^1]', f'"{LONG}" (Doe 1995, 4).'],
    )
    def test_a_cited_quotation_is_left_alone(self, text: str, tmp_path: Path) -> None:
        assert self.slots(f"{text}\n\n[^1]: A book.\n", tmp_path) == []

    def test_an_odd_quotation_mark_makes_no_guess(self, tmp_path: Path) -> None:
        assert self.slots(f'A 5" pipe and "{LONG}".', tmp_path) == []

    def test_a_block_quotation_and_an_indented_paragraph(self, tmp_path: Path) -> None:
        assert self.slots(f'> "{LONG}"\n', tmp_path) == [("quote", True)]
        assert self.slots(f"> {LONG}\n", tmp_path) == [("indented", False)]

    def test_a_bracketed_note_is_one_and_an_insertion_is_not(self, tmp_path: Path) -> None:
        piece = proposal_of(
            f'\\[Add the budget here\\] Then "{LONG} \\[names several men\\]" and \\[sic\\].',
            tmp_path,
        )["pieces"][0]
        assert [(slot["kind"], slot["text"]) for slot in piece["slots"]] == [
            ("note", "Add the budget here"),
            ("quote", f'"{LONG} [names several men]"'),
        ]
        assert without_slots(piece["body"]) == (
            f'[Add the budget here] Then "{LONG} [names several men]" and [sic].'
        )

    def test_the_slot_characters_cannot_come_from_the_document(self, tmp_path: Path) -> None:
        piece = proposal_of("A \ue0000\ue001 trick.", tmp_path)["pieces"][0]
        assert piece["body"] == "A 0 trick."
        assert piece["slots"] == []


class TestRefusals:
    def test_not_a_word_file(self) -> None:
        with pytest.raises(UnreadableDocument, match=r"not a \.docx file"):
            read_document(b"plain text")

    def test_a_zip_with_no_document_in_it(self) -> None:
        with pytest.raises(UnreadableDocument, match="no Word document"):
            read_document(archive({"other.txt": b"x"}))

    def test_a_file_that_unpacks_to_too_much(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(word_import, "MAX_UNPACKED_BYTES", 10)
        with pytest.raises(UnreadableDocument, match="too large"):
            read_document(archive({"word/document.xml": b"x" * 11}))

    def test_a_damaged_document_says_so(self) -> None:
        with pytest.raises(UnreadableDocument, match="could not be read"):
            read_document(archive({"word/document.xml": b"<not xml"}))


def archive(files: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as target:
        for name, contents in files.items():
            target.writestr(name, contents)
    return buffer.getvalue()


class FakeCursor:
    def __init__(self, connection: FakeConnection) -> None:
        self.connection = connection

    def __enter__(self) -> FakeCursor:
        return self

    def __exit__(self, *_: object) -> None:
        return None

    def execute(self, sql: str, params: tuple[Any, ...]) -> None:
        self.connection.statements.append((" ".join(sql.split()), params))

    def fetchone(self) -> dict[str, Any] | None:
        return self.connection.row

    def close(self) -> None:
        return None


class FakeConnection:
    def __init__(self, row: dict[str, Any] | None) -> None:
        self.row = row
        self.statements: list[tuple[str, tuple[Any, ...]]] = []

    def cursor(self) -> FakeCursor:
        return FakeCursor(self)

    def commit(self) -> None:
        return None

    def rollback(self) -> None:
        return None


class TestJob:
    def test_a_failure_is_recorded_for_the_page_rather_than_retried(self) -> None:
        connection = FakeConnection({"state": "pending", "document": b"no"})
        word_import.run(connection, None, {"importId": 4})  # type: ignore[arg-type]
        sql, params = connection.statements[-1]
        assert "document = NULL" in sql and "state = 'pending'" in sql
        assert params[0] == "failed" and "not a .docx file" in params[2] and params[3] == 4

    @pytest.mark.parametrize("row", [None, {"state": "ready", "document": None}])
    def test_one_already_read_or_thrown_away_is_skipped(self, row: dict[str, Any] | None) -> None:
        connection = FakeConnection(row)
        word_import.run(connection, None, {"importId": 4})  # type: ignore[arg-type]
        assert len(connection.statements) == 1


class TestNothingIsLostFromNotes:
    def test_a_list_in_a_footnote_keeps_its_items(self, tmp_path: Path) -> None:
        [piece] = proposal_of(
            "# One\n\nClaim.[^1]\n\n[^1]: Sources:\n\n    - Alpha, 12\n    - Beta, *Title*, 45\n\n"
            "    See also Gamma.\n",
            tmp_path,
        )["pieces"]
        # Pandoc gives the items of a list in a footnote as plain paragraphs.
        assert piece["body"] == "Claim.^[Sources: Alpha, 12 Beta, *Title*, 45 See also Gamma.]"

    def test_a_list_read_as_a_list_keeps_its_items_too(self) -> None:
        def words(text: str) -> list[dict[str, Any]]:
            return [{"t": "Plain", "c": [{"t": "Str", "c": text}]}]

        items = [words("Alpha"), [*words("Beta"), {"t": "BulletList", "c": [words("Inner")]}]]
        assert write_note([*words("See:"), {"t": "BulletList", "c": items}]) == (
            "^[See: Alpha; Beta Inner]"
        )

    def test_a_table_in_a_footnote_keeps_its_words(self, tmp_path: Path) -> None:
        [piece] = proposal_of(
            "# One\n\nClaim.[^1]\n\n[^1]: Seen in\n\n    | Box | Folder |\n    |---|---|\n"
            "    | 4 | 12 |\n",
            tmp_path,
        )["pieces"]
        assert "Box; Folder 4; 12" in piece["body"]

    def test_a_footnote_on_a_chapter_title_moves_to_its_first_paragraph(
        self, tmp_path: Path
    ) -> None:
        proposal = proposal_of(
            "# Chapter 1[^1]\n\nFirst.\n\nSecond.\n\n# Chapter 2[^2]\n\n## 2.1 Inner\n\nText.\n\n"
            "[^1]: Title from a poem.\n\n[^2]: Another.\n",
            tmp_path,
        )
        assert [(piece["title"], piece["body"]) for piece in proposal["pieces"]] == [
            ("Chapter 1", "First.^[Title from a poem.]\n\nSecond."),
            ("Chapter 2", "^[Another.]"),
            ("2.1 Inner", "Text."),
        ]
        assert proposal["footnotes"] == 2


class TestOtherQuotationMarks:
    @pytest.mark.parametrize(("opening", "closing"), [("„", "”"), ("„", "“"), ("«", "»")])
    def test_an_insertion_inside_is_not_a_reminder(
        self, tmp_path: Path, opening: str, closing: str
    ) -> None:
        [piece] = proposal_of(
            f"# One\n\nHe wrote {opening}{LONG} [an insertion by me] more{closing} then "
            f"left. [Find the exact date]\n",
            tmp_path,
        )["pieces"]
        assert [(slot["kind"], slot["ticked"]) for slot in piece["slots"]] == [
            ("quote", True),
            ("note", True),
        ]
        assert "[an insertion by me] more" + closing in piece["body"]

    def test_a_quotation_inside_one_does_not_end_it(self, tmp_path: Path) -> None:
        [piece] = proposal_of(
            f"# One\n\n„{LONG} “a phrase inside” and on”, then „short“ and “more”.\n", tmp_path
        )["pieces"]
        assert [slot["kind"] for slot in piece["slots"]] == ["quote"]
        assert "and on”\ue0000\ue001, then" in piece["body"]

    def test_a_german_quotation_inside_an_english_one(self, tmp_path: Path) -> None:
        inner = "„they left before dawn as the roads were unsafe“"
        later = "“the clerk wrote down every single word”"
        note = f"[Then check whether {later} is right]"
        [piece] = proposal_of(
            f"# One\n\n“She said {inner} and then went” and {later}. {note}\n\n"
            f"“He read {inner} and resumed.” {note}\n",
            tmp_path,
        )["pieces"]
        assert [slot["kind"] for slot in piece["slots"]] == [
            "quote",
            "quote",
            "note",
            "quote",
            "note",
        ]
        assert "then went”\ue0000\ue001 and" in piece["body"]
        assert "every single word”\ue0001\ue001." in piece["body"]
        # Whatever is made of the slots, no word is there twice.
        assert piece["body"].count("the clerk wrote") == 3

    @pytest.mark.parametrize("ending", ["—", " —", "–", "", "."])
    def test_a_german_quotation_that_breaks_off(self, tmp_path: Path, ending: str) -> None:
        [piece] = proposal_of(
            f"# One\n\nShe said „{LONG} [the three soldiers there] and then{ending}“ and left.\n",
            tmp_path,
        )["pieces"]
        assert [slot["kind"] for slot in piece["slots"]] == ["quote"]
        assert "[the three soldiers there]" in piece["body"]

    @pytest.mark.parametrize("dots", ["...", ". . .", " . . .", "…"])
    def test_an_inner_quotation_that_starts_mid_sentence(self, tmp_path: Path, dots: str) -> None:
        [piece] = proposal_of(
            f"# One\n\n„{LONG} quoting “{dots} so we left” [emphasis in the original] at noon“.\n",
            tmp_path,
        )["pieces"]
        assert [slot["kind"] for slot in piece["slots"]] == ["quote"]

    @pytest.mark.parametrize("after", ["...", " ...", "…"])
    def test_an_ellipsis_behind_a_quotation_that_breaks_off(
        self, tmp_path: Path, after: str
    ) -> None:
        [piece] = proposal_of(
            f"# One\n\nShe wrote „{LONG} [the three soldiers there] and—“{after} and left.\n",
            tmp_path,
        )["pieces"]
        assert [slot["kind"] for slot in piece["slots"]] == ["quote"]

    def test_a_note_that_may_be_inside_a_quotation_is_not_ticked(self, tmp_path: Path) -> None:
        # The link makes the inner opening mark look like the end of the outer quotation.
        [piece] = proposal_of(
            f"# One\n\n„{LONG} as “[the relief program](https://example.org) was a success” "
            "[emphasis in the original] and nothing else.“ Next [come back to this].\n",
            tmp_path,
        )["pieces"]
        notes = [slot for slot in piece["slots"] if slot["kind"] == "note"]
        assert [(slot["text"], slot["ticked"]) for slot in notes] == [
            ("emphasis in the original", False),
            ("come back to this", True),
        ]

    def test_an_inner_quotation_that_starts_in_italics(self, tmp_path: Path) -> None:
        [piece] = proposal_of(
            f"# One\n\n„{LONG} quoting “*... so we left*” [emphasis in the original] at noon“.\n",
            tmp_path,
        )["pieces"]
        assert [slot["kind"] for slot in piece["slots"]] == ["quote"]

    def test_a_german_quotation_that_breaks_off_inside_an_english_one(self, tmp_path: Path) -> None:
        [piece] = proposal_of(
            f"# One\n\n“{LONG} [all three of them] „we were outside and—“ … before he left.”\n",
            tmp_path,
        )["pieces"]
        assert [slot["kind"] for slot in piece["slots"]] == ["quote"]

    def test_marks_that_do_not_pair_up_never_copy_text(self, tmp_path: Path) -> None:
        long = "a b c d e f g h"
        [piece] = proposal_of(
            f"# One\n\n„{long} [to do “{long} later on] {long}” and “{long} „{long}.\n", tmp_path
        )["pieces"]
        assert piece["body"].count("a b c") == 5

    def test_a_note_right_behind_a_quotation(self, tmp_path: Path) -> None:
        [piece] = proposal_of(f"# One\n\n“{LONG}”[find the page number]\n", tmp_path)["pieces"]
        assert piece["body"].count("find the page number") == 1
        assert [slot["kind"] for slot in piece["slots"]] == ["quote", "note"]

    def test_an_indented_quotation_is_known_by_them(self, tmp_path: Path) -> None:
        [piece] = proposal_of(f"# One\n\n> „{LONG}”\n", tmp_path)["pieces"]
        assert [slot["kind"] for slot in piece["slots"]] == ["quote"]
