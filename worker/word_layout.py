"""The pages of a Word file: the template it starts from, and its page numbers.

Pandoc takes every style, margin, header and footer from a reference document.
A university's own template is that document when there is one. Without it, this
makes one from Pandoc's default and the settings of the committee copy.

A .docx is a zip of XML. The few changes needed are made to its text, because
parsing and writing it back would rename the namespaces Word lists by prefix in
`mc:Ignorable`, and Word then refuses the file.
"""

from __future__ import annotations

import re
import subprocess
import zipfile
from pathlib import Path
from typing import Any

# A few kilobytes can unpack to gigabytes, and Pandoc would read them all.
MAX_UNPACKED_BYTES = 300 * 1024 * 1024

DOCUMENT = "word/document.xml"
TWIPS_PER_INCH = 1440

LINE_SPACING = {"double": 480, "one_and_a_half": 360, "single": 240}
PAGE_NUMBERS = {
    "bottom_center": ("footer", "center"),
    "bottom_right": ("footer", "right"),
    "top_right": ("header", "right"),
}

# Left by layout.lua where the chapters begin.
MAIN_STARTS = '<w:p><w:pPr><w:pStyle w:val="DspMainStarts"/></w:pPr></w:p>'

_SECTION = re.compile(r"<w:sectPr\b[^>]*/>|<w:sectPr\b[^>]*>.*?</w:sectPr>", re.DOTALL)
_NAMESPACES = (
    'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
)


class TemplateError(RuntimeError):
    """The university's template is not something a Word file can start from."""


def check_template(path: Path) -> None:
    try:
        with zipfile.ZipFile(path) as archive:
            entries = archive.infolist()
    except zipfile.BadZipFile as error:
        raise TemplateError("The Word template is not a Word file.") from error
    names = {entry.filename for entry in entries}
    if DOCUMENT not in names or "word/styles.xml" not in names:
        raise TemplateError("The Word template has no Word document inside it.")
    if sum(entry.file_size for entry in entries) > MAX_UNPACKED_BYTES:
        raise TemplateError("The Word template is too large once unpacked.")


def _read(path: Path) -> dict[str, bytes]:
    with zipfile.ZipFile(path) as archive:
        return {entry.filename: archive.read(entry) for entry in archive.infolist()}


def _write(path: Path, parts: dict[str, bytes]) -> None:
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, contents in parts.items():
            archive.writestr(name, contents)


def _replace_once(text: str, old: str, new: str) -> str:
    if old not in text:
        raise TemplateError(f"Pandoc's default Word file has no {old!r}.")
    return text.replace(old, new, 1)


def build_reference(target: Path, page: dict[str, Any]) -> Path:
    """Pandoc's default reference document, set out as the settings ask."""
    subprocess.run(  # noqa: S603 - fixed argv, no shell
        ["pandoc", f"--output={target}", "--print-default-data-file=reference.docx"],  # noqa: S607
        check=True,
        capture_output=True,
        timeout=60,
    )
    parts = _read(target)
    kind, alignment = PAGE_NUMBERS[page["pageNumbers"]]
    margins = {side: round(float(size) * TWIPS_PER_INCH) for side, size in page["margins"].items()}

    parts["word/styles.xml"] = _styled(
        parts["word/styles.xml"].decode("utf-8"), LINE_SPACING[page["lineSpacing"]]
    ).encode("utf-8")

    root = "ftr" if kind == "footer" else "hdr"
    parts["word/pagenumber.xml"] = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f"<w:{root} {_NAMESPACES}><w:p><w:pPr><w:jc w:val=\"{alignment}\"/></w:pPr>"
        '<w:r><w:fldChar w:fldCharType="begin"/></w:r>'
        '<w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>'
        '<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r>'
        f'<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p></w:{root}>'
    ).encode()
    parts["[Content_Types].xml"] = _replace_once(
        parts["[Content_Types].xml"].decode("utf-8"),
        "</Types>",
        '<Override PartName="/word/pagenumber.xml" ContentType="application/'
        f'vnd.openxmlformats-officedocument.wordprocessingml.{kind}+xml"/></Types>',
    ).encode("utf-8")
    parts["word/_rels/document.xml.rels"] = _replace_once(
        parts["word/_rels/document.xml.rels"].decode("utf-8"),
        "</Relationships>",
        '<Relationship Id="rIdPageNumber" Target="pagenumber.xml" Type="http://schemas.'
        f'openxmlformats.org/officeDocument/2006/relationships/{kind}"/></Relationships>',
    ).encode("utf-8")

    section = (
        f'<w:sectPr {_NAMESPACES}><w:{kind}Reference w:type="default" r:id="rIdPageNumber"/>'
        '<w:pgSz w:w="12240" w:h="15840"/>'
        f'<w:pgMar w:top="{margins["top"]}" w:right="{margins["right"]}" '
        f'w:bottom="{margins["bottom"]}" w:left="{margins["left"]}" '
        'w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
    )
    document = parts[DOCUMENT].decode("utf-8")
    parts[DOCUMENT] = _with_last_section(document, section).encode("utf-8")
    _write(target, parts)
    return target


def _styled(styles: str, line: int) -> str:
    """One typeface throughout, black headings, and the line spacing of the text."""
    # The default is set in the theme's two typefaces, with blue headings.
    styles = re.sub(
        r"<w:rFonts\b[^>]*Theme[^>]*/>",
        '<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" '
        'w:eastAsia="Times New Roman" w:cs="Times New Roman"/>',
        styles,
    )

    single = 'w:line="240" w:lineRule="auto"'
    # Every other paragraph of text is based on Body Text and follows it.
    spacing = {
        "BodyText": f'<w:spacing w:before="0" w:after="0" w:line="{line}" w:lineRule="auto"/>'
        '<w:ind w:firstLine="720"/>',
        # Chicago keeps a block quotation and the bibliography single spaced.
        "BlockText": f'<w:spacing w:before="0" w:after="240" {single}/>',
        "Bibliography": f'<w:spacing w:before="0" w:after="240" {single}/>'
        '<w:ind w:left="720" w:hanging="720"/>',
        "Compact": f'<w:spacing w:before="36" w:after="36" {single}/><w:ind w:firstLine="0"/>',
    }

    def restyle(match: re.Match[str]) -> str:
        style, identifier = match.group(0), match.group(1)
        if identifier.startswith(("Heading", "TOCHeading", "Title", "Subtitle")):
            style = re.sub(r"<w:color\b[^>]*/>", '<w:color w:val="000000"/>', style)
            style = re.sub(r'(<w:spacing\b[^>]*w:after=)"0"', r'\1"240"', style)
        if identifier in spacing:
            style = re.sub(r"<w:pPr\s*/>", "<w:pPr><w:spacing/></w:pPr>", style)
            style = re.sub(r"<w:spacing\b[^>]*/>", spacing[identifier], style)
        return style

    return re.sub(
        r'<w:style\b[^>]*w:styleId="([^"]+)".*?</w:style>', restyle, styles, flags=re.DOTALL
    )


def _with_last_section(document: str, section: str) -> str:
    found = list(_SECTION.finditer(document))
    if not found:
        return _replace_once(document, "</w:body>", f"{section}</w:body>")
    last = found[-1]
    return document[: last.start()] + section + document[last.end() :]


def _numbered(section: str, attributes: str, *, starts_page: bool) -> str:
    """A section with its own page numbering, everything else as it was."""
    if section.endswith("/>"):
        section = section[:-2].rstrip() + "></w:sectPr>"
    section = re.sub(r"<w:pgNumType\b[^>]*/>", "", section)
    numbering = f"<w:pgNumType {attributes}/>"
    if starts_page:
        section = re.sub(r"<w:type\b[^>]*/>", "", section)
        # In the order the format fixes: headers and footers, notes, then type.
        head = re.match(
            r"<w:sectPr\b[^>]*>(?:\s*<w:(?:header|footer)Reference\b[^>]*/>)*"
            r"(?:\s*<w:(?:footnotePr|endnotePr)\b(?:[^>]*/>|.*?</w:(?:footnotePr|endnotePr)>))*",
            section,
            re.DOTALL,
        )
        end = head.end() if head else 0
        section = f'{section[:end]}<w:type w:val="nextPage"/>{section[end:]}'
    after = list(
        re.finditer(
            r"<w:(?:lnNumType|pgBorders|paperSrc|pgMar|pgSz|type)\b(?:[^>]*/>|.*?</w:pgBorders>)",
            section,
            re.DOTALL,
        )
    )
    if after:
        end = max(match.end() for match in after)
        return section[:end] + numbering + section[end:]
    return re.sub(r"(<w:sectPr\b[^>]*>)", rf"\1{numbering}", section, count=1)


def number_pages(path: Path) -> None:
    """Front matter i, ii, iii, and page 1 where the chapters begin."""
    parts = _read(path)
    document = parts[DOCUMENT].decode("utf-8")
    # Pandoc writes the marker as it was given, so it is found as it was given.
    if MAIN_STARTS not in document:
        return
    found = list(_SECTION.finditer(document))
    section = found[-1].group(0) if found else "<w:sectPr/>"
    document = _with_last_section(
        document, _numbered(section, 'w:fmt="decimal" w:start="1"', starts_page=True)
    )
    front = _numbered(section, 'w:fmt="lowerRoman" w:start="1"', starts_page=False)
    document = document.replace(
        MAIN_STARTS, f"<w:p><w:pPr>{front}</w:pPr></w:p>", 1
    )
    parts[DOCUMENT] = document.encode("utf-8")
    _write(path, parts)
