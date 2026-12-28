"""Rendering an assembled manuscript with Pandoc.

This handler is deliberately thin. The web application has already walked the
outline, applied the visibility filter, demoted headings and rewritten
references into Pandoc syntax; it left a Markdown file and a CSL-JSON
bibliography in the build's staging directory. Everything this module does is
run Pandoc over them and store the result.

That division matters. Re-implementing reference parsing here would duplicate
it across two languages, and re-implementing the visibility filter would put a
second copy of the rule outside the chokepoint CLAUDE.md requires it to live
in. The safest worker is one that makes no decisions about who may see what.
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any

import pymysql

from worker.config import Config
from worker.db import fetch_one, transaction
from worker.storage import Backend, StorageObjectNotFound, create_backend
from worker.word_layout import build_reference, check_template, number_pages

LOGGER = logging.getLogger("worker.manuscript")

PANDOC_TIMEOUT_SECONDS = 900

# Output format -> (pandoc writer, file extension, MIME type)
FORMATS: dict[str, tuple[str, str, str]] = {
    "pdf": ("pdf", "pdf", "application/pdf"),
    "docx": ("docx", "docx",
             "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
    "html": ("html5", "html", "text/html"),
    "latex": ("latex", "tex", "application/x-tex"),
    "markdown": ("markdown", "md", "text/markdown"),
}

# Vendored with the application, so citations render identically here and on
# the web pages.
CSL_STYLE = Path(__file__).resolve().parents[2] / "dist" / "citations" / "styles" / \
    "chicago-notes-bibliography-17th-edition.csl"
CSL_STYLE_FALLBACK = Path(__file__).resolve().parents[2] / "src" / "citations" / "styles" / \
    "chicago-notes-bibliography-17th-edition.csl"


LAYOUT_FILTER = Path(__file__).resolve().parents[1] / "filters" / "layout.lua"
LAYOUTS = Path(__file__).resolve().parents[1] / "layouts"

# PDF version -> margins, and the TeX added to the base.
PDF_LAYOUTS: dict[str, tuple[str, tuple[str, ...]]] = {
    "reading": ("margin=1in", ("base.tex",)),
    # The wide margin is for handwriting.
    "editing": ("top=1in,bottom=1in,left=1in,right=2.5in", ("base.tex", "editing.tex")),
    # The margins here give way to the university's.
    "committee": ("margin=1in", ("base.tex", "committee.tex")),
}

LINE_SPACING_TEX = {
    "double": r"\doublespacing",
    "one_and_a_half": r"\onehalfspacing",
    "single": r"\singlespacing",
}
PAGE_NUMBERS_TEX = {
    "bottom_center": r"\fancyfoot[C]",
    "bottom_right": r"\fancyfoot[R]",
    "top_right": r"\fancyhead[R]",
}

NOTE_FILTER = Path(__file__).resolve().parents[1] / "filters" / "notes.lua"
IMAGE_FILTER = Path(__file__).resolve().parents[1] / "filters" / "images.lua"

# Formats that carry the pictures themselves. A .tex or .md file is text and
# has nowhere to put them, so those keep the address the prose was written with.
IMAGE_FORMATS = frozenset({"pdf", "docx", "html"})

IMAGE_MIME_TYPES = {"jpg": "image/jpeg", "png": "image/png"}


class CompileError(RuntimeError):
    """Pandoc could not produce the document."""


def _style_path() -> Path:
    """The compiled tree is preferred; the source tree is the dev fallback."""
    if CSL_STYLE.is_file():
        return CSL_STYLE
    if CSL_STYLE_FALLBACK.is_file():
        return CSL_STYLE_FALLBACK
    raise CompileError("The Chicago CSL style is missing from the image.")


def _prepare_images(
    backend: Backend, build_id: int, fmt: str, workspace: Path
) -> Path:
    """Makes the document's images local and returns the map the filter reads.

    The web application has already decided which images this audience may see
    and named the stored file behind each; this only fetches those files.
    """
    try:
        listed = json.loads(
            backend.read_bytes(f"builds/{build_id}/images.json").decode("utf-8")
        )
    except StorageObjectNotFound:
        # A build staged before images were listed.
        listed = []

    directory = workspace / "images"
    directory.mkdir()
    mapping: dict[str, str] = {}

    for index, image in enumerate(listed):
        extension = str(image["extension"])
        if extension not in IMAGE_MIME_TYPES:
            raise CompileError(f"unknown image type {extension!r} for build {build_id}")

        target = directory / f"image-{index}.{extension}"
        try:
            fetched = backend.fetch_to_file(str(image["storageKey"]), target)
        except StorageObjectNotFound as error:
            raise CompileError(f"the file behind {image['src']} is missing") from error

        if fmt == "html":
            # The page is downloaded as one file, so its pictures go inside it.
            encoded = base64.b64encode(fetched.read_bytes()).decode("ascii")
            mapping[image["src"]] = f"data:{IMAGE_MIME_TYPES[extension]};base64,{encoded}"
            continue

        if fetched != target:
            # Local storage hands back the stored file, whose name is a hash
            # with no extension; Word and TeX need one.
            shutil.copyfile(fetched, target)
        mapping[image["src"]] = str(target)

    map_file = workspace / "image-map.json"
    map_file.write_text(json.dumps(mapping), encoding="utf-8")
    return map_file


def run(
    connection: pymysql.connections.Connection,
    config: Config,
    payload: dict[str, Any],
) -> None:
    build_id = payload.get("buildId")
    # bool is a subclass of int, so `isinstance(x, int)` alone would let
    # `true` through and put "builds/True" into a storage path.
    if not isinstance(build_id, int) or isinstance(build_id, bool) or build_id <= 0:
        raise ValueError("payload.buildId must be a positive integer")

    build = fetch_one(
        connection,
        """
        SELECT id, manuscript_item_id, format, layout, choices, audience, state
          FROM manuscript_build
         WHERE id = %s
        """,
        (build_id,),
    )
    if build is None:
        LOGGER.info("build %s no longer exists, skipping", build_id)
        return

    fmt = str(build["format"])
    if fmt not in FORMATS:
        raise ValueError(f"unknown build format {fmt!r}")
    layout = str(build["layout"])
    if layout not in PDF_LAYOUTS:
        raise ValueError(f"unknown build layout {layout!r}")
    choices = json.loads(build["choices"]) if build["choices"] else {}

    _mark_running(connection, build_id)

    try:
        stored = _compile(
            config,
            build_id,
            fmt,
            layout=layout,
            number_sections=choices.get("numberSections") is True,
            page=choices.get("page"),
            template_key=_template_key(connection, choices.get("wordTemplateFileId")),
        )
    except Exception as error:  # noqa: BLE001 - recorded on the build, then re-raised
        _mark_failed(connection, build_id, str(error))
        raise

    _mark_succeeded(connection, build_id, stored)
    LOGGER.info("build %s produced %s (%s bytes)", build_id, fmt, stored["byte_size"])


def _template_key(
    connection: pymysql.connections.Connection, file_id: int | None
) -> str | None:
    """Where the university's Word template is kept, for a build that uses it."""
    if file_id is None:
        return None
    row = fetch_one(connection, "SELECT storage_key FROM file_object WHERE id = %s", (file_id,))
    if row is None:
        raise CompileError("The Word template this file was to follow is gone.")
    return str(row["storage_key"])


def _committee_tex(page: dict[str, Any], workspace: Path) -> list[str]:
    """The university's settings. Every word of TeX here is this module's own."""
    place = PAGE_NUMBERS_TEX[page["pageNumbers"]] + r"{\thepage}"
    settings = workspace / "settings.tex"
    settings.write_text(
        "\n".join(
            [
                r"\AtBeginDocument{" + LINE_SPACING_TEX[page["lineSpacing"]] + "}",
                place,
                # The first page of a chapter has a style of its own.
                r"\fancypagestyle{plain}{\fancyhf{}" + place + "}",
            ]
        ),
        encoding="utf-8",
    )
    return [
        *(
            f"--variable=geometry={side}={float(page['margins'][side]):.2f}in"
            for side in ("top", "right", "bottom", "left")
        ),
        f"--include-in-header={settings}",
    ]


def _word_arguments(
    backend: Backend,
    layout: str,
    page: dict[str, Any] | None,
    template_key: str | None,
    workspace: Path,
) -> list[str]:
    """The document a Word file takes its styles, margins and headers from."""
    arguments = ["--metadata=word-sections:true"] if layout == "committee" else []
    reference = workspace / "reference.docx"
    if template_key is not None:
        try:
            fetched = backend.fetch_to_file(template_key, reference)
        except StorageObjectNotFound as error:
            raise CompileError("The Word template's file is missing from storage.") from error
        check_template(fetched)
        if fetched != reference:
            shutil.copyfile(fetched, reference)
    elif layout == "committee" and page is not None:
        build_reference(reference, page)
    else:
        return arguments
    return [*arguments, f"--reference-doc={reference}"]


def _layout_arguments(
    fmt: str, layout: str, page: dict[str, Any] | None = None, workspace: Path | None = None
) -> list[str]:
    """How the pages look. What is on them was settled before they got here."""
    if fmt == "html":
        return [f"--include-in-header={LAYOUTS / 'page.html'}"]
    if fmt not in ("pdf", "latex"):
        return []

    geometry, headers = PDF_LAYOUTS[layout]
    committee: list[str] = []
    if layout == "committee":
        if page is None or workspace is None:
            raise CompileError("a committee copy has no settings to follow")
        geometry = ""
        committee = _committee_tex(page, workspace)
    return [
        # A report starts each top-level heading on a new page, as a chapter.
        "--top-level-division=chapter",
        "--variable=documentclass=report",
        "--variable=fontsize=12pt",
        "--variable=papersize=letter",
        *(f"--variable=geometry={value}" for value in geometry.split(",") if value),
        *(f"--include-in-header={LAYOUTS / name}" for name in headers),
        *committee,
    ]


def _compile(
    config: Config,
    build_id: int,
    fmt: str,
    *,
    layout: str = "reading",
    number_sections: bool = False,
    page: dict[str, Any] | None = None,
    template_key: str | None = None,
) -> dict[str, Any]:
    writer, extension, mime_type = FORMATS[fmt]

    backend = create_backend(config)

    with tempfile.TemporaryDirectory(prefix=f"dsp-build-{build_id}-") as workspace:
        # Pandoc takes paths, and --resource-path has to name a real directory,
        # so the staged input is made local whichever backend holds it. With
        # the local backend nothing is copied; with S3 this is the download.
        try:
            document = backend.fetch_to_file(
                f"builds/{build_id}/document.md", Path(workspace) / "document.md"
            )
        except StorageObjectNotFound as error:
            raise CompileError(f"assembled document missing for build {build_id}") from error

        try:
            references = backend.fetch_to_file(
                f"builds/{build_id}/references.json", Path(workspace) / "references.json"
            )
        except StorageObjectNotFound:
            # A manuscript citing nothing stages no bibliography. Not an error.
            references = Path(workspace) / "references.json"

        output = Path(workspace) / f"manuscript.{extension}"

        command = [
            "pandoc",
            str(document),
            # header_attributes is what turns the assembler's {#sec-...} into
            # real cross-reference targets.
            "--from=markdown+header_attributes+fenced_code_attributes",
            f"--to={writer}",
            f"--output={output}",
            "--standalone",
            # Before the citations are numbered.
            f"--lua-filter={NOTE_FILTER}",
            "--citeproc",
            f"--csl={_style_path()}",
            "--resource-path",
            str(document.parent),
            *_layout_arguments(fmt, layout, page, Path(workspace)),
        ]

        if fmt == "docx":
            command += _word_arguments(backend, layout, page, template_key, Path(workspace))

        if number_sections:
            # The document's metadata reaches only TeX; Word and HTML are
            # numbered by Pandoc itself.
            command.append("--number-sections")

        if references.is_file() and references.stat().st_size > 2:
            command.append(f"--bibliography={references}")

        if fmt == "pdf":
            # Tectonic fetches only the TeX packages a document actually uses,
            # rather than shipping a multi-gigabyte TeX Live.
            command.append("--pdf-engine=tectonic")

        environment = None
        if fmt in IMAGE_FORMATS:
            map_file = _prepare_images(backend, build_id, fmt, Path(workspace))
            command.append(f"--lua-filter={IMAGE_FILTER}")
            environment = {**os.environ, "DSP_IMAGE_MAP": str(map_file)}

        # After the images, so that one replaced by its description is not listed
        # as a figure.
        command.append(f"--lua-filter={LAYOUT_FILTER}")

        LOGGER.info("running pandoc for build %s -> %s", build_id, fmt)
        # No shell: the argument list goes straight to execve, so nothing in a
        # title or a path can be read as a shell metacharacter.
        completed = subprocess.run(  # noqa: S603 - fixed argv, no shell
            command,
            capture_output=True,
            env=environment,
            timeout=PANDOC_TIMEOUT_SECONDS,
            check=False,
        )

        log = completed.stderr.decode("utf-8", "replace").strip()
        if completed.returncode != 0:
            raise CompileError(f"pandoc exited {completed.returncode}: {log[:4000]}")
        if not output.is_file():
            raise CompileError("pandoc reported success but produced no file")

        if fmt == "docx" and layout == "committee":
            number_pages(output)

        contents = output.read_bytes()
        sha256 = hashlib.sha256(contents).hexdigest()
        storage_key = f"files/{sha256[0:2]}/{sha256[2:4]}/{sha256}"
        # The backend stores a file that is already complete, so nothing
        # truncated is ever addressable at the address its hash promises.
        backend.put_file(storage_key, output)

        return {
            "sha256": sha256,
            "byte_size": len(contents),
            "mime_type": mime_type,
            "storage_key": storage_key,
            "filename": f"manuscript.{extension}",
            "log": log,
        }


def _mark_running(connection: pymysql.connections.Connection, build_id: int) -> None:
    with transaction(connection) as cursor:
        cursor.execute(
            "UPDATE manuscript_build SET state = 'running' WHERE id = %s",
            (build_id,),
        )


def _mark_succeeded(
    connection: pymysql.connections.Connection,
    build_id: int,
    stored: dict[str, Any],
) -> None:
    with transaction(connection) as cursor:
        # Content-addressed: identical bytes reuse the existing row rather
        # than colliding on the unique key.
        cursor.execute("SELECT id FROM file_object WHERE sha256 = %s", (stored["sha256"],))
        existing = cursor.fetchone()

        if existing is None:
            cursor.execute(
                """
                INSERT INTO file_object
                  (sha256, byte_size, mime_type, original_filename, storage_key)
                VALUES (%s, %s, %s, %s, %s)
                """,
                (
                    stored["sha256"],
                    stored["byte_size"],
                    stored["mime_type"],
                    stored["filename"],
                    stored["storage_key"],
                ),
            )
            file_object_id = cursor.lastrowid
        else:
            file_object_id = existing["id"]

        cursor.execute(
            """
            UPDATE manuscript_build
               SET state = 'succeeded', file_object_id = %s, log = %s, finished_at = NOW(3)
             WHERE id = %s
            """,
            (file_object_id, stored["log"][:60000] or None, build_id),
        )


def _mark_failed(
    connection: pymysql.connections.Connection,
    build_id: int,
    message: str,
) -> None:
    # The runner will retry, but the operator should be able to read what went
    # wrong without waiting for the attempts to be exhausted.
    connection.rollback()
    with transaction(connection) as cursor:
        cursor.execute(
            """
            UPDATE manuscript_build
               SET state = 'failed', log = %s, finished_at = NOW(3)
             WHERE id = %s
            """,
            (message[:60000], build_id),
        )
