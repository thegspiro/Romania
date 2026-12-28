"""The committee copy: a Word file and the TeX of a PDF, to a university's format."""

from __future__ import annotations

import json
import re
import zipfile
from pathlib import Path
from typing import Any

import pytest

from worker.jobs import manuscript_compile
from worker.jobs.manuscript_compile import CompileError
from worker.tests.test_manuscript_compile import BIBLIOGRAPHY, make_config, requires_pandoc
from worker.word_layout import MAIN_STARTS, TemplateError, _numbered, check_template

PAGE: dict[str, Any] = {
    "lineSpacing": "double",
    "margins": {"top": 1, "right": 1, "bottom": 1.25, "left": 1.5},
    "pageNumbers": "bottom_center",
}

DOCUMENT = """---
pagetitle: "Smoke"
running-head: "Smoke"
---

::: {.dsp-part name="title_page"}
:::

::: {.dsp-line .title custom-style="Title"}
An Invented Title
:::

::: {.dsp-part name="contents"}
:::

::: {.dsp-part name="main"}
:::

# First Chapter

It was cold.[@the-hooligan-year, 45]

# Second Chapter

> A longer passage.

::: {.dsp-part name="bibliography"}
:::

# Bibliography

::: {#refs}
:::
"""


def _compile(root: Path, **options: Any) -> bytes:
    staging = root / "builds" / "1"
    staging.mkdir(parents=True, exist_ok=True)
    (staging / "document.md").write_text(DOCUMENT, encoding="utf-8")
    (staging / "references.json").write_text(json.dumps(BIBLIOGRAPHY), encoding="utf-8")
    stored = manuscript_compile._compile(make_config(root), 1, **options)
    return (root / stored["storage_key"]).read_bytes()


def _parts(contents: bytes, path: Path) -> dict[str, str]:
    path.write_bytes(contents)
    with zipfile.ZipFile(path) as archive:
        return {
            name: archive.read(name).decode("utf-8")
            for name in archive.namelist()
            if name.endswith((".xml", ".rels"))
        }


def _style(styles: str, identifier: str) -> str:
    found = re.search(rf'<w:style\b[^>]*w:styleId="{identifier}".*?</w:style>', styles, re.DOTALL)
    assert found is not None
    return found.group(0)


@requires_pandoc
class TestWord:
    def test_it_follows_the_settings(self, tmp_path: Path) -> None:
        parts = _parts(
            _compile(tmp_path, fmt="docx", layout="committee", page=PAGE), tmp_path / "out.docx"
        )
        document, styles = parts["word/document.xml"], parts["word/styles.xml"]

        assert MAIN_STARTS not in document
        sections = re.findall(r"<w:sectPr\b.*?</w:sectPr>", document, re.DOTALL)
        assert len(sections) == 2
        assert 'w:fmt="lowerRoman" w:start="1"' in sections[0]
        assert 'w:fmt="decimal" w:start="1"' in sections[1]
        assert document.index(sections[0]) < document.index("First Chapter</w:t>")
        for section in sections:
            assert 'w:bottom="1800"' in section
            assert 'w:left="2160"' in section
            assert "footerReference" in section
        assert " PAGE " in parts["word/pagenumber.xml"]

        assert 'w:line="480"' in _style(styles, "BodyText")
        for single in ("BlockText", "Bibliography", "Compact"):
            assert 'w:line="240"' in _style(styles, single)
        assert "Theme=" not in _style(styles, "Heading1")
        assert "4F81BD" not in _style(styles, "Heading1")
        # Real footnotes, which is what a committee comments on.
        assert "The Hooligan Year" in parts["word/footnotes.xml"]

    @pytest.mark.parametrize(
        ("place", "part"), [("top_right", "header"), ("bottom_right", "footer")]
    )
    def test_the_page_number_goes_where_it_is_asked_for(
        self, tmp_path: Path, place: str, part: str
    ) -> None:
        parts = _parts(
            _compile(
                tmp_path,
                fmt="docx",
                layout="committee",
                page={**PAGE, "pageNumbers": place, "lineSpacing": "single"},
            ),
            tmp_path / "out.docx",
        )
        assert f"w:{part}Reference" in parts["word/document.xml"]
        assert f"wordprocessingml.{part}+xml" in parts["[Content_Types].xml"]
        assert 'w:jc w:val="right"' in parts["word/pagenumber.xml"]

    def test_a_template_decides_instead(self, tmp_path: Path) -> None:
        made = _compile(tmp_path, fmt="docx", layout="committee", page=PAGE)
        source, template = tmp_path / "made.docx", tmp_path / "template.dotx"
        source.write_bytes(made)
        with zipfile.ZipFile(source) as archive, zipfile.ZipFile(template, "w") as target:
            for name in archive.namelist():
                contents = archive.read(name)
                if name == "[Content_Types].xml":
                    contents = contents.replace(b"document.main+xml", b"template.main+xml")
                if name == "word/document.xml":
                    contents = contents.replace(b'w:left="2160"', b'w:left="1999"')
                    contents = contents.replace(b"First Chapter", b"Text of the template")
                target.writestr(name, contents)

        for layout, sections in (("committee", 2), ("reading", 1)):
            document = _parts(
                _compile(
                    tmp_path,
                    fmt="docx",
                    layout=layout,
                    page=PAGE,
                    template_key="template.dotx",
                ),
                tmp_path / "out.docx",
            )["word/document.xml"]
            assert document.count('w:left="1999"') == sections
            assert "Text of the template" not in document

    def test_other_versions_are_as_they_were(self, tmp_path: Path) -> None:
        document = _parts(_compile(tmp_path, fmt="docx"), tmp_path / "out.docx")[
            "word/document.xml"
        ]
        assert "pgNumType" not in document
        assert MAIN_STARTS not in document


@requires_pandoc
class TestTex:
    def test_it_follows_the_settings(self, tmp_path: Path) -> None:
        tex = _compile(tmp_path, fmt="latex", layout="committee", page=PAGE).decode("utf-8")
        assert "[top=1.00in,right=1.00in,bottom=1.25in,left=1.50in]{geometry}" in tex
        assert r"\AtBeginDocument{\doublespacing}" in tex
        assert r"\fancyfoot[C]{\thepage}" in tex
        assert r"\linenumbers" not in tex

    @pytest.mark.parametrize(
        "changed",
        [{"lineSpacing": r"\input{x}"}, {"pageNumbers": "nowhere"}, {"margins": {"top": "x"}}],
    )
    def test_a_setting_it_does_not_know_never_reaches_tex(
        self, tmp_path: Path, changed: dict[str, Any]
    ) -> None:
        with pytest.raises((KeyError, ValueError)):
            _compile(tmp_path, fmt="latex", layout="committee", page={**PAGE, **changed})

    def test_it_is_not_made_without_settings(self, tmp_path: Path) -> None:
        with pytest.raises(CompileError, match="no settings"):
            _compile(tmp_path, fmt="latex", layout="committee")


class TestTemplate:
    @requires_pandoc
    def test_a_missing_one_is_said(self, tmp_path: Path) -> None:
        with pytest.raises(CompileError, match="missing from storage"):
            _compile(tmp_path, fmt="docx", template_key="files/aa/bb/none")

    def test_it_has_to_be_a_word_file(self, tmp_path: Path) -> None:
        path = tmp_path / "x.docx"
        path.write_bytes(b"PK\x03\x04 not a zip")
        with pytest.raises(TemplateError, match="not a Word file"):
            check_template(path)
        with zipfile.ZipFile(path, "w") as archive:
            archive.writestr("xl/workbook.xml", "<x/>")
        with pytest.raises(TemplateError, match="no Word document"):
            check_template(path)


def test_numbering_keeps_the_order_word_expects() -> None:
    section = (
        '<w:sectPr w:rsidR="1"><w:headerReference w:type="first" r:id="rId1"/>'
        '<w:footnotePr><w:numFmt w:val="decimal"/></w:footnotePr><w:type w:val="continuous"/>'
        '<w:pgSz w:w="1" w:h="2"/><w:pgMar w:top="1"/><w:pgNumType w:start="7"/>'
        '<w:cols w:space="720"/><w:titlePg/></w:sectPr>'
    )
    assert re.findall(r"<w:(\w+)", _numbered(section, 'w:start="1"', starts_page=True)) == [
        "sectPr", "headerReference", "footnotePr", "numFmt", "type", "pgSz", "pgMar",
        "pgNumType", "cols", "titlePg",
    ]
    assert _numbered("<w:sectPr/>", 'w:start="1"', starts_page=False) == (
        '<w:sectPr><w:pgNumType w:start="1"/></w:sectPr>'
    )
