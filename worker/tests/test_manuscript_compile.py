"""Rendering an assembled manuscript with Pandoc.

The handler is deliberately thin -- it makes no visibility decisions and does
no reference parsing -- so what is worth testing is the part that would be
silently wrong: that Pandoc is invoked with the arguments Chicago citations
need, that its output lands content-addressed at the right key, and that a
failure is recorded on the build rather than swallowed.

The end-to-end case runs the real Pandoc. It is skipped when Pandoc is not
installed, so check the output before believing a green run covered it.
"""

from __future__ import annotations

import json
import re
import shutil
import zipfile
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from PIL import Image

from worker.config import Config
from worker.jobs import manuscript_compile
from worker.jobs.manuscript_compile import FORMATS, CompileError

PANDOC = shutil.which("pandoc")
requires_pandoc = pytest.mark.skipif(PANDOC is None, reason="pandoc is not installed")

NOTE_CASES: dict[str, Any] = json.loads(
    (Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "written-notes.json").read_text(
        encoding="utf-8"
    )
)

DOCUMENT = """---
title: "A Dissertation on Romania"
author: "Test Operator"
link-citations: true
---

# Opening Chapter {#sec-essay-opening-chapter}

The commission met in July.[@the-hooligan-year, 45-47]

## Conclusion {#sec-essay-conclusion}

See [Opening Chapter](#sec-essay-opening-chapter).
"""

BIBLIOGRAPHY: list[dict[str, Any]] = [
    {
        "id": "the-hooligan-year",
        "type": "book",
        "title": "The Hooligan Year",
        "author": [{"family": "Ionescu", "given": "Maria"}],
        "publisher": "Humanitas",
        "publisher-place": "Bucharest",
        "issued": {"date-parts": [[1998]]},
    }
]


def make_config(storage_root: Path) -> Config:
    return Config(
        db_host="127.0.0.1",
        db_port=3306,
        db_name="dissertation_test",
        db_user="dissertation",
        db_password="testpass",
        poll_interval_seconds=1,
        max_attempts=3,
        batch_size=1,
        stale_lock_minutes=10,
        storage_root=storage_root,
        backup_root=storage_root / "backups",
        geocoder_base_url="https://example.invalid",
        geocoder_user_agent=None,
        log_level="CRITICAL",
    )


def stage(storage_root: Path, build_id: int, *, bibliography: bool = True) -> None:
    staging = storage_root / "builds" / str(build_id)
    staging.mkdir(parents=True, exist_ok=True)
    (staging / "document.md").write_text(DOCUMENT, encoding="utf-8")
    if bibliography:
        (staging / "references.json").write_text(
            json.dumps(BIBLIOGRAPHY, indent=2), encoding="utf-8"
        )


class TestFormats:
    def test_every_format_names_a_writer_extension_and_mime_type(self) -> None:
        assert set(FORMATS) == {"pdf", "docx", "html", "latex", "markdown"}
        for writer, extension, mime_type in FORMATS.values():
            assert writer
            assert extension.isalnum()
            assert "/" in mime_type


class TestStyle:
    def test_a_missing_style_is_an_error_rather_than_silently_unstyled(
        self, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
    ) -> None:
        # Rendering without the Chicago style would produce a document whose
        # citations are wrong in a way nobody notices until submission.
        monkeypatch.setattr(manuscript_compile, "CSL_STYLE", tmp_path / "absent.csl")
        monkeypatch.setattr(manuscript_compile, "CSL_STYLE_FALLBACK", tmp_path / "absent2.csl")
        with pytest.raises(CompileError):
            manuscript_compile._style_path()

    def test_the_vendored_style_is_present_in_the_source_tree(self) -> None:
        assert manuscript_compile._style_path().is_file()


class TestCompile:
    def test_a_missing_document_is_reported_not_ignored(self, tmp_path: Path) -> None:
        config = make_config(tmp_path)
        with pytest.raises(CompileError, match="assembled document missing"):
            manuscript_compile._compile(config, 1, "html")

    def test_pandoc_is_invoked_without_a_shell_and_with_citeproc(
        self, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
    ) -> None:
        config = make_config(tmp_path)
        stage(tmp_path, 7)
        recorded: dict[str, Any] = {}

        class Completed:
            returncode = 0
            stderr = b""

        def fake_run(command: list[str], **kwargs: Any) -> Completed:
            recorded["command"] = command
            recorded["kwargs"] = kwargs
            # Pandoc's job is to write the output file; stand in for it.
            output = next(arg.split("=", 1)[1] for arg in command if arg.startswith("--output="))
            Path(output).write_bytes(b"<h1>Opening Chapter</h1>")
            return Completed()

        monkeypatch.setattr(manuscript_compile.subprocess, "run", fake_run)
        stored = manuscript_compile._compile(config, 7, "html")

        command = recorded["command"]
        assert command[0] == "pandoc"
        assert "--citeproc" in command
        assert any(arg.startswith("--csl=") for arg in command)
        assert any(arg.startswith("--bibliography=") for arg in command)
        assert "--from=markdown+header_attributes+fenced_code_attributes" in command
        assert "--to=html5" in command
        # A fixed argv straight to execve: nothing in a title or path can be
        # read as a shell metacharacter.
        assert recorded["kwargs"].get("shell") in (None, False)
        assert recorded["kwargs"].get("timeout") == manuscript_compile.PANDOC_TIMEOUT_SECONDS

        # Stored content-addressed, at the same layout the TypeScript side uses.
        assert stored["storage_key"] == (
            f"files/{stored['sha256'][0:2]}/{stored['sha256'][2:4]}/{stored['sha256']}"
        )
        written = (tmp_path / stored["storage_key"]).read_bytes()
        assert written == b"<h1>Opening Chapter</h1>"
        assert stored["byte_size"] == len(written)
        # Nothing partial is left beside it.
        assert list((tmp_path / stored["storage_key"]).parent.glob("*.partial")) == []

    def test_a_pdf_build_selects_the_tectonic_engine(
        self, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
    ) -> None:
        config = make_config(tmp_path)
        stage(tmp_path, 8)
        recorded: dict[str, Any] = {}

        class Completed:
            returncode = 0
            stderr = b""

        def fake_run(command: list[str], **kwargs: Any) -> Completed:
            recorded["command"] = command
            output = next(arg.split("=", 1)[1] for arg in command if arg.startswith("--output="))
            Path(output).write_bytes(b"%PDF-1.7\n")
            return Completed()

        monkeypatch.setattr(manuscript_compile.subprocess, "run", fake_run)
        manuscript_compile._compile(config, 8, "pdf")
        assert "--pdf-engine=tectonic" in recorded["command"]

    def test_an_empty_bibliography_is_not_passed_to_pandoc(
        self, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
    ) -> None:
        # `--bibliography` pointing at `[]` makes Pandoc warn on every run.
        config = make_config(tmp_path)
        stage(tmp_path, 9, bibliography=False)
        (tmp_path / "builds" / "9" / "references.json").write_text("[]", encoding="utf-8")
        recorded: dict[str, Any] = {}

        class Completed:
            returncode = 0
            stderr = b""

        def fake_run(command: list[str], **kwargs: Any) -> Completed:
            recorded["command"] = command
            output = next(arg.split("=", 1)[1] for arg in command if arg.startswith("--output="))
            Path(output).write_bytes(b"x")
            return Completed()

        monkeypatch.setattr(manuscript_compile.subprocess, "run", fake_run)
        manuscript_compile._compile(config, 9, "html")
        assert not any(arg.startswith("--bibliography=") for arg in recorded["command"])

    def test_a_nonzero_exit_carries_pandoc_stderr_into_the_error(
        self, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
    ) -> None:
        config = make_config(tmp_path)
        stage(tmp_path, 10)

        class Completed:
            returncode = 43
            stderr = b"YAML parse exception on line 3"

        monkeypatch.setattr(manuscript_compile.subprocess, "run", lambda *a, **k: Completed())
        with pytest.raises(CompileError, match="YAML parse exception"):
            manuscript_compile._compile(config, 10, "html")

    def test_success_without_an_output_file_is_still_a_failure(
        self, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
    ) -> None:
        config = make_config(tmp_path)
        stage(tmp_path, 11)

        class Completed:
            returncode = 0
            stderr = b""

        monkeypatch.setattr(manuscript_compile.subprocess, "run", lambda *a, **k: Completed())
        with pytest.raises(CompileError, match="produced no file"):
            manuscript_compile._compile(config, 11, "html")

    def test_the_staging_path_is_taken_from_the_configured_root(self, tmp_path: Path) -> None:
        # `resolve` anchors the build directory under the configured root, so
        # pointing the worker elsewhere finds nothing rather than reading the
        # previous root's files.
        stage(tmp_path, 12)
        elsewhere = replace(make_config(tmp_path), storage_root=tmp_path / "nested")
        with pytest.raises(CompileError, match="assembled document missing"):
            manuscript_compile._compile(elsewhere, 12, "html")


class TestRunValidation:
    @pytest.mark.parametrize("build_id", ["7", 7.0, None, True, False, 0, -1, {"id": 7}])
    def test_a_build_id_that_is_not_an_integer_is_refused(
        self, build_id: Any, tmp_path: Path
    ) -> None:
        # build_id reaches a storage path through an f-string, so it must be an
        # integer before anything else happens. `True` is caught too: bool is a
        # subclass of int, and "builds/True" is not a directory anyone meant.
        with pytest.raises(ValueError, match="buildId"):
            manuscript_compile.run(None, make_config(tmp_path), {"buildId": build_id})

    def test_a_missing_build_id_is_refused(self, tmp_path: Path) -> None:
        with pytest.raises(ValueError, match="buildId"):
            manuscript_compile.run(None, make_config(tmp_path), {})


@requires_pandoc
class TestEndToEnd:
    def test_html_carries_chicago_footnotes_and_a_bibliography(self, tmp_path: Path) -> None:
        config = make_config(tmp_path)
        stage(tmp_path, 20)

        stored = manuscript_compile._compile(config, 20, "html")
        html = (tmp_path / stored["storage_key"]).read_text(encoding="utf-8")

        assert stored["mime_type"] == "text/html"
        # Both sections, with the assembler's anchors preserved as real ids.
        assert 'id="sec-essay-opening-chapter"' in html
        assert 'id="sec-essay-conclusion"' in html
        assert "#sec-essay-opening-chapter" in html

        # Chicago notes-bibliography: a numbered footnote and a reference list
        # entry, rendered by citeproc rather than written by hand.
        assert "footnote-ref" in html
        assert "The Hooligan Year" in html
        assert "45" in html
        assert "Humanitas" in html
        # The citation key itself must not survive into the rendered document.
        assert "@the-hooligan-year" not in html

    def test_the_same_document_compiles_to_docx(self, tmp_path: Path) -> None:
        config = make_config(tmp_path)
        stage(tmp_path, 21)

        stored = manuscript_compile._compile(config, 21, "docx")
        contents = (tmp_path / stored["storage_key"]).read_bytes()

        assert stored["mime_type"].endswith("wordprocessingml.document")
        # A DOCX is a zip; the magic bytes are the cheapest real assertion.
        assert contents[:2] == b"PK"
        assert stored["byte_size"] > 0

    def test_identical_output_is_stored_once(self, tmp_path: Path) -> None:
        config = make_config(tmp_path)
        stage(tmp_path, 30)
        stage(tmp_path, 31)

        first = manuscript_compile._compile(config, 30, "html")
        second = manuscript_compile._compile(config, 31, "html")

        assert first["sha256"] == second["sha256"]
        assert first["storage_key"] == second["storage_key"]

    def test_side_by_side_citations_and_a_semicolon_stay_in_the_footnote(
        self, tmp_path: Path
    ) -> None:
        # The syntax `referencesToPandoc` emits, read by the real Pandoc.
        stage(tmp_path, 40)
        other = {**BIBLIOGRAPHY[0], "id": "raport", "title": "Raport"}
        staging = tmp_path / "builds" / "40"
        (staging / "references.json").write_text(
            json.dumps([*BIBLIOGRAPHY, other]), encoding="utf-8"
        )
        (staging / "document.md").write_text(
            "One.[@raport, f. 12; @the-hooligan-year, 3]\n\n"
            "Two.[@raport, 45\\; see also 47]\n\n"
            "[@raport]<!-- -->: three.\n",
            encoding="utf-8",
        )
        stored = manuscript_compile._compile(make_config(tmp_path), 40, "html")
        html = (tmp_path / stored["storage_key"]).read_text(encoding="utf-8")
        # Pandoc wraps lines and joins abbreviations with a non-breaking space.
        html = " ".join(html.split())
        body, _, notes = html.partition('class="footnotes')

        assert body.count("footnote-ref") == 3
        assert "see also 47" not in body
        assert "see also 47" in notes
        assert "f. 12" in notes
        assert ": three." in body

    @pytest.mark.parametrize("case", NOTE_CASES["cases"], ids=lambda case: case["name"])
    def test_footnotes_read_as_they_do_on_the_web_page(
        self, tmp_path: Path, case: dict[str, Any]
    ) -> None:
        # The web side of the same file is tests/unit/written-notes.test.ts.
        stage(tmp_path, 41)
        staging = tmp_path / "builds" / "41"
        (staging / "references.json").write_text(
            json.dumps(NOTE_CASES["references"]), encoding="utf-8"
        )
        (staging / "document.md").write_text(case["pandoc"] + "\n", encoding="utf-8")
        stored = manuscript_compile._compile(make_config(tmp_path), 41, "html")
        html = (tmp_path / stored["storage_key"]).read_text(encoding="utf-8")
        printed = [
            " ".join(re.sub(r"<[^>]+>", "", note).replace("↩︎", "").split())
            for note in re.findall(r'<li id="fn\d+">(.*?)</li>', html, re.DOTALL)
        ]
        assert printed == case["notes"]

    def test_an_empty_note_is_dropped_only_where_it_is_a_note(self, tmp_path: Path) -> None:
        stage(tmp_path, 42)
        (tmp_path / "builds" / "42" / "document.md").write_text(
            "One.^[] Two.^[Kept.]\n\n~~~text\nPress ^[] here.\n~~~\n\n    ^[ ] indented\n\n"
            "Term\n\n:   Meaning.\n\n    More.^[ ]\n",
            encoding="utf-8",
        )
        stored = manuscript_compile._compile(make_config(tmp_path), 42, "html")
        html = (tmp_path / stored["storage_key"]).read_text(encoding="utf-8")
        assert len(re.findall(r'<li id="fn\d+">', html)) == 1
        assert "Press ^[] here." in html
        assert "^[ ] indented" in html

    def test_a_note_of_raw_markup_is_not_empty(self, tmp_path: Path) -> None:
        stage(tmp_path, 43)
        (tmp_path / "builds" / "43" / "document.md").write_text(
            "One.^[] Two.^[\\textsc{Archive copy only.}]\n", encoding="utf-8"
        )
        stored = manuscript_compile._compile(make_config(tmp_path), 43, "latex")
        tex = (tmp_path / stored["storage_key"]).read_text(encoding="utf-8")
        assert tex.count("\\footnote{") == 1
        assert "Archive copy only." in tex
        # A web page cannot print it, or a comment, and gets no number for them.
        document = tmp_path / "builds" / "43" / "document.md"
        document.write_text(
            document.read_text(encoding="utf-8") + "\nThree.^[<!-- check -->]\n", encoding="utf-8"
        )
        stored = manuscript_compile._compile(make_config(tmp_path), 43, "html")
        assert 'id="fn1"' not in (tmp_path / stored["storage_key"]).read_text(encoding="utf-8")

    @pytest.mark.parametrize(
        ("fmt", "raw"),
        [("html", "`<!-- a --><b>Kept</b><!-- b -->`{=html}"), ("markdown", "\\textsc{Kept}")],
    )
    def test_raw_markup_the_format_prints_is_kept(self, tmp_path: Path, fmt: str, raw: str) -> None:
        stage(tmp_path, 45)
        (tmp_path / "builds" / "45" / "document.md").write_text(f"One.^[{raw}]\n", encoding="utf-8")
        stored = manuscript_compile._compile(make_config(tmp_path), 45, fmt)
        assert "Kept" in (tmp_path / stored["storage_key"]).read_text(encoding="utf-8")

    def test_an_empty_note_inside_another_goes_too(self, tmp_path: Path) -> None:
        stage(tmp_path, 44)
        (tmp_path / "builds" / "44" / "document.md").write_text(
            "A.^[Outer.^[] End.] B.^[“\u00a0”]\n", encoding="utf-8"
        )
        stored = manuscript_compile._compile(make_config(tmp_path), 44, "html")
        html = (tmp_path / stored["storage_key"]).read_text(encoding="utf-8")
        assert html.count('id="fnref1"') == 1
        assert html.count('id="fnref2"') == 1



@requires_pandoc
class TestLayout:
    """The markers `partMarker` in document-parts.ts writes, read by layout.lua.

    TeX itself is not installed where these run, so they read the LaTeX that
    would be handed to it. The smoke test compiles a real PDF in the image.
    """

    PARTS = (
        '---\npagetitle: "T"\nrunning-head: "50% of T_1"\nnumbersections: true\n---\n\n'
        '::: {.dsp-part name="title_page"}\n:::\n\n'
        '::: {.dsp-line .title custom-style="Title"}\nThe *Title*\n:::\n\n'
        '::: {.dsp-part name="committee"}\n:::\n\n'
        '::: {.dsp-line .signature custom-style="Signature"}\nJane Roe\n:::\n\n'
        '::: {.dsp-part name="contents"}\n:::\n\n'
        '::: {.dsp-part name="tables"}\n:::\n\n'
        '::: {.dsp-part name="figures"}\n:::\n\n'
        '::: {.dsp-part name="main"}\n:::\n\n'
        "# Opening {#sec-essay-opening}\n\nWords.[@the-hooligan-year, 4] "
        "[\\[source needed\\]]{.dsp-mark .dsp-source-needed}\n\n"
        "| A |\n|---|\n| 1 |\n\n: Counted things\n\n"
        "# Later\n\nMore.\n\n"
        '::: {.dsp-part name="appendix"}\n:::\n\n# Appendix A\n\n## Part\n\n'
        '::: {.dsp-part name="bibliography"}\n:::\n\n# Bibliography\n\n'
        "::: {#refs}\n:::\n\n"
        '::: {.dsp-part name="vita"}\n:::\n\n# Vita\n\nBorn.\n'
    )

    def _render(self, root: Path, fmt: str, text: str | None = None, **options: Any) -> bytes:
        stage(root, 60)
        (root / "builds" / "60" / "document.md").write_text(text or self.PARTS, encoding="utf-8")
        stored = manuscript_compile._compile(make_config(root), 60, fmt, **options)
        return (root / stored["storage_key"]).read_bytes()

    def test_front_matter_has_roman_numerals_and_chapter_one_starts_at_one(
        self, tmp_path: Path
    ) -> None:
        tex = self._render(tmp_path, "latex", number_sections=True).decode("utf-8")
        order = [
            "\\pagenumbering{roman}",
            "\\begin{titlepage}",
            "\\rule{4in}{0.4pt}",
            "\\tableofcontents",
            "\\listoftables",
            "\\pagenumbering{arabic}",
            "\\chapter{Opening}",
            "\\chapter*{Appendix A}",
            "\\section*{Part}",
            "\\chapter*{Bibliography}",
            "{CSLReferences}",
            "\\chapter*{Vita}",
        ]
        body = tex[tex.index("\\begin{document}") :]
        assert [body.index(piece) for piece in order] == sorted(
            body.index(piece) for piece in order
        )
        # There are no figures, so there is no list of them.
        assert "\\listoffigures" not in body
        assert "\\renewcommand{\\dsprunninghead}{50\\% of T\\_1}" in body
        assert "dsp-part" not in body

    def test_one_chapter_keeps_its_number(self, tmp_path: Path) -> None:
        text = '::: {.dsp-part name="main" number="4"}\n:::\n\n# Fourth\n\nWords.\n'
        tex = self._render(tmp_path, "latex", text, number_sections=True).decode("utf-8")
        assert "\\setcounter{chapter}{3}" in tex
        assert "\\pagenumbering{roman}" not in tex

    def test_an_editing_copy_adds_line_numbers_and_a_wide_margin(
        self, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
    ) -> None:
        reading = manuscript_compile._layout_arguments("pdf", "reading")
        editing = manuscript_compile._layout_arguments("pdf", "editing")
        assert not any("editing.tex" in argument for argument in reading)
        assert any(argument.endswith("editing.tex") for argument in editing)
        assert "--variable=geometry=right=2.5in" in editing
        for argument in [*reading, *editing]:
            if argument.startswith("--include-in-header="):
                assert Path(argument.split("=", 1)[1]).is_file()

    def test_a_mark_is_highlighted_by_a_command_every_version_defines(
        self, tmp_path: Path
    ) -> None:
        tex = self._render(tmp_path, "latex").decode("utf-8")
        assert "\\dspmarksource{" in tex[tex.index("\\begin{document}") :]
        assert "\\newcommand{\\dspmarksource}" in tex

    def test_word_gets_lists_it_fills_in_and_a_page_for_each_chapter(
        self, tmp_path: Path
    ) -> None:
        (tmp_path / "out.docx").write_bytes(self._render(tmp_path, "docx", number_sections=True))
        with zipfile.ZipFile(tmp_path / "out.docx") as archive:
            text = archive.read("word/document.xml").decode("utf-8")
        assert 'TOC \\o "1-3"' in text
        assert 'TOC \\h \\z \\t "Table Caption,1"' in text
        assert "Image Caption" not in text
        # Between every two of: title, committee, contents, tables, the two
        # chapters, appendix, bibliography, vita.
        assert text.count('<w:br w:type="page"/>') == 8

    def test_a_web_page_and_markdown_get_a_contents_list_of_links(self, tmp_path: Path) -> None:
        html = self._render(tmp_path, "html").decode("utf-8")
        assert '<a href="#sec-essay-opening"' in html
        assert "<title>T</title>" in html
        assert html.count("Counted things") == 2
        markdown = self._render(tmp_path, "markdown").decode("utf-8")
        assert "[Opening](#sec-essay-opening)" in markdown
        # Nothing about the machine that made it.
        assert str(tmp_path) not in markdown

    def test_a_document_staged_before_there_were_parts_still_compiles(
        self, tmp_path: Path
    ) -> None:
        tex = self._render(tmp_path, "latex", DOCUMENT).decode("utf-8")
        assert "\\maketitle" in tex
        assert "\\chapter{Opening Chapter}" in tex


@requires_pandoc
class TestImages:
    @staticmethod
    def _stage(root: Path, build_id: int, images: list[dict[str, str]]) -> bytes:
        staging = root / "builds" / str(build_id)
        staging.mkdir(parents=True)
        (staging / "document.md").write_text(
            "![The square](/files/1/web)\n\n"
            "![Withheld scene](/files/2/web)\n\n"
            "Inline ![host file](/etc/hostname) here.\n",
            encoding="utf-8",
        )
        (staging / "images.json").write_text(json.dumps(images), encoding="utf-8")
        picture = root / "source.png"
        Image.new("RGB", (4, 4), "red").save(picture)
        stored = root / "files" / "ab" / "cd" / "photo"
        stored.parent.mkdir(parents=True)
        shutil.copyfile(picture, stored)
        return stored.read_bytes()

    LISTED = [{"src": "/files/1/web", "storageKey": "files/ab/cd/photo", "extension": "png"}]

    def test_word_output_embeds_listed_images_and_describes_the_rest(self, tmp_path: Path) -> None:
        picture = self._stage(tmp_path, 50, self.LISTED)
        stored = manuscript_compile._compile(make_config(tmp_path), 50, "docx")

        with zipfile.ZipFile(tmp_path / stored["storage_key"]) as archive:
            media = [name for name in archive.namelist() if name.startswith("word/media/")]
            text = archive.read("word/document.xml").decode("utf-8")
            assert [archive.read(name) for name in media] == [picture]
        assert text.count("Withheld scene") == 1
        assert "host file" in text
        assert "/files/" not in text

    def test_html_output_carries_its_images_inside_the_file(self, tmp_path: Path) -> None:
        self._stage(tmp_path, 51, self.LISTED)
        stored = manuscript_compile._compile(make_config(tmp_path), 51, "html")
        html = (tmp_path / stored["storage_key"]).read_text(encoding="utf-8")

        assert html.count("<img") == 1
        assert 'src="data:image/png;base64,' in html
        assert "/files/2/web" not in html

    def test_a_listed_image_with_no_stored_file_fails_by_name(self, tmp_path: Path) -> None:
        self._stage(tmp_path, 52, [{**self.LISTED[0], "storageKey": "files/ab/cd/gone"}])
        with pytest.raises(CompileError, match="/files/1/web is missing"):
            manuscript_compile._compile(make_config(tmp_path), 52, "docx")

    def test_a_build_staged_before_images_were_listed_still_compiles(self, tmp_path: Path) -> None:
        self._stage(tmp_path, 53, [])
        (tmp_path / "builds" / "53" / "images.json").unlink()
        assert manuscript_compile._compile(make_config(tmp_path), 53, "docx")["byte_size"] > 0
