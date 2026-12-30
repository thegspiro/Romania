"""Reading an HTML copy of a book into pages. Every text here is invented."""

from __future__ import annotations

from typing import Any

import pytest

from worker.jobs.source_text import UnreadableFile, describe, read_html


def read(body: str, head: str = "") -> dict[str, Any]:
    return read_html(f"<!DOCTYPE html><html><head>{head}</head><body>{body}</body></html>".encode())


def page(number: str, inner: str, ident: str = "x") -> str:
    return (
        f'<section class="page" id="{ident}"><div class="pn"><span>{number}</span>'
        f"<span>PDF page 9</span></div>{inner}</section>"
    )


class TestPages:
    def test_each_printed_page_with_its_number(self) -> None:
        pages = read(
            page("Page 45", "<h2>A Heading</h2><p>One <i>two</i>\n three.</p>")
            + page("Page xii", "<blockquote>Set in.</blockquote>")
            + page("Pages 60–61", "<ul><li>First</li><li>Second</li></ul>")
            + page("Unnumbered page", "<p>Plates.</p>")
        )["pages"]
        assert pages == [
            {"label": "45", "body": "A Heading\n\nOne two three."},
            {"label": "xii", "body": "Set in."},
            {"label": "60–61", "body": "First\n\nSecond"},
            {"label": None, "body": "Plates."},
        ]

    def test_footnote_numbers_leave_the_sentence_and_stay_on_the_note(self) -> None:
        body = read(
            page(
                "Page 1",
                "<p>It ended.<sup>12</sup> So it did <sup>3</sup>. The 1<sup>st</sup> time.</p>"
                '<p class="note first"><sup>12</sup> See the <b>file</b>.</p>',
            )
        )["pages"][0]["body"]
        assert body == "It ended. So it did. The 1st time.\n\n12 See the file."

    def test_a_raised_number_after_a_measurement_is_part_of_it(self) -> None:
        found = read(
            page(
                "1",
                "<p>It covered 200 m<sup>2</sup> and 5km<sup>3</sup>.<sup>2</sup> "
                "For him<sup>2</sup> too. The well was 5 m<sup><a href='#n2'>2</a></sup> deep, "
                "the other 6 m<a href='#n3'><sup>3</sup></a>.</p>",
            )
        )
        assert found["pages"][0]["body"] == (
            "It covered 200 m² and 5km³. For him too. The well was 5 m deep, the other 6 m."
        )

    def test_pictures_contents_and_scripts_are_left_behind(self) -> None:
        found = read(
            "<nav><ul><li>Contents</li></ul></nav><p>Loose words.</p>"
            + page(
                "Page 1",
                '<p>Before.</p><figure class="scan"><figcaption class="pn">Scan</figcaption>'
                '<img alt="Scan" src="data:image/webp;base64,AAAA"></figure><p>After.</p>',
            )
            + "<script>var x = '<p>no</p>';</script>"
        )
        assert [entry["body"] for entry in found["pages"]] == ["Before.\n\nAfter."]

    def test_tables_keep_their_cells_apart(self) -> None:
        body = read(
            page("Page 1", "<table><tr><th>Year</th><th>Number</th></tr><tr><td>1</td><td>2</td>")
        )["pages"][0]["body"]
        assert body == "Year | Number\n\n1 | 2"

    def test_tags_left_open_do_not_run_pages_together(self) -> None:
        pages = read(page("Page 1", "<p>One<p>Two <i>open") + page("Page 2", "<p>Three"))["pages"]
        assert [entry["body"] for entry in pages] == ["One\n\nTwo open", "Three"]

    def test_a_section_inside_a_page_does_not_end_it(self) -> None:
        pages = read_html(
            b'<section class="page"><div class="pn">page 45</div><p>Before.</p>'
            b"<section><h2>Inner</h2><p>Within.</p></section>Loose.<p>After.</p></section>"
            b'<section class="page"><div class="pn">page 46</div><p>Next.</p></section>'
        )["pages"]
        assert pages == [
            {"label": "45", "body": "Before.\n\nInner\n\nWithin.\n\nLoose.\n\nAfter."},
            {"label": "46", "body": "Next."},
        ]

    def test_an_ordinary_web_page_is_one_page_without_a_number(self) -> None:
        found = read("<h1>A Report</h1><p>One.</p><p>Two.</p>", "<title>Site</title>")
        assert found["pages"] == [{"label": None, "body": "One.\n\nTwo."}]
        assert found["source"]["title"] == "A Report"

    def test_other_encodings_are_read(self) -> None:
        html = '<meta charset="iso-8859-2"><p>Bucureşti</p>'.encode("iso-8859-2")
        assert read_html(html)["pages"][0]["body"] == "Bucureşti"

    @pytest.mark.parametrize("contents", [b"", b"<html><body><img src=x></body></html>"])
    def test_a_file_without_text_is_refused(self, contents: bytes) -> None:
        with pytest.raises(UnreadableFile):
            read_html(contents)


class TestDescription:
    def test_is_read_from_the_heading(self) -> None:
        found = read(
            '<header><h1>The Quiet Winter</h1><p class="meta">Ana Popa<br>'
            "Cluj: Example Press, 1998. ISBN 978-1-23-456789-0.</p>"
            '<p class="about">Converted from PDF.</p></header>' + page("Page 1", "<p>Text.</p>"),
            '<meta name="author" content="Ana Popa">',
        )
        assert found["source"] == {
            "type": "book",
            "title": "The Quiet Winter",
            "authors": "Popa, Ana",
            "publisherPlace": "Cluj",
            "publisher": "Example Press",
            "issued": "1998",
            "isbn": "978-1-23-456789-0",
        }
        assert found["description"].endswith("ISBN 978-1-23-456789-0.")
        assert found["pages"] == [{"label": "1", "body": "Text."}]

    @pytest.mark.parametrize(
        ("line", "expected"),
        [
            (
                # The book's subject is not its date.
                "In Winter: The Events of 1989, ed. Jan van Dijk and Ion Pop "
                "(Example Press, 2011), pp. 11–35.",
                {
                    "type": "chapter",
                    "containerTitle": "Winter: The Events of 1989",
                    "editors": "van Dijk, Jan\nPop, Ion",
                    "publisher": "Example Press",
                    "issued": "2011",
                    "page": "11–35",
                },
            ),
            (
                "Chapter 26 in Remembering, ed. Ion Pop (Example University Press), pp. 533–548.",
                {
                    "type": "chapter",
                    "containerTitle": "Remembering",
                    "editors": "Pop, Ion",
                    "publisher": "Example University Press",
                    "page": "533–548",
                },
            ),
            ("Chapter 4, in a volume edited by Ion Pop.", {"type": "chapter"}),
            (
                "Journal of Examples, vol. 11/12, 2008/2009, pp. 237–261.",
                {
                    "type": "article-journal",
                    "containerTitle": "Journal of Examples",
                    "volume": "11/12",
                    "issued": "2008/2009",
                    "page": "237–261",
                },
            ),
            (
                "Annals, Politics, XVI, no. 2 (2014).",
                {
                    "type": "article-journal",
                    "containerTitle": "Annals, Politics",
                    "volume": "XVI",
                    "issue": "2",
                    "issued": "2014",
                },
            ),
            (
                "PhD thesis, Example University, August 2010.",
                {
                    "type": "thesis",
                    "genre": "PhD thesis",
                    "publisher": "Example University",
                    "issued": "2010",
                },
            ),
        ],
    )
    def test_reads_the_usual_forms(self, line: str, expected: dict[str, str]) -> None:
        found = describe("T", "Pop", ["Pop", line])
        assert found == {"title": "T", "authors": "Pop", **expected}

    def test_an_edited_book_has_an_editor_and_no_author(self) -> None:
        found = describe("T", "Edited by Ana Popa and Ion Pop", ["x", "Cluj: Example, 1999."])
        assert found["editors"] == "Popa, Ana\nPop, Ion"
        assert "authors" not in found

    @pytest.mark.parametrize(
        ("written", "expected"),
        [
            ("Popa, Ana", "Popa, Ana"),
            ("Popa, Ana Maria; Pop, Ion", "Popa, Ana Maria\nPop, Ion"),
            ("Ana Popa, Ion Pop", "Popa, Ana\nPop, Ion"),
            ("Ana Popa, Ion Pop, and Jan von Example", "Popa, Ana\nPop, Ion\nvon Example, Jan"),
        ],
    )
    def test_each_author_is_one_line(self, written: str, expected: str) -> None:
        assert describe("T", written, ["x"])["authors"] == expected

    def test_a_missing_year_is_left_missing(self) -> None:
        assert "issued" not in describe("T", "Pop", ["Pop", "EXAMPLE, ISBN 978-80-86816-01-2."])
