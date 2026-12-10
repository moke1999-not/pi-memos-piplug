"""One-request, in-memory document worker. Python >=3.10; no installs or downloads.

stdin: {"extension": ".pdf|.docx|.xlsx|.pptx", "base64": "..."}
stdout: {"text": "..."} (exit 0), or a static {"error": {"code", "message"}} (exit 1).
No document paths, temporary files, Office automation, macro execution or OCR.
"""

import base64
import binascii
import contextlib
import datetime
import io
import json
import logging
import stat
import sys
import zipfile
from xml.parsers import expat

MAX_INPUT_BYTES = 20 * 1024 * 1024
MAX_TEXT_CHARS = 512 * 1024  # UTF-16 units, matching JavaScript's String.length.
MAX_REQUEST_BYTES = ((MAX_INPUT_BYTES + 2) // 3) * 4 + 1024
MAX_OUTPUT_BYTES = 4 * 1024 * 1024
MAX_ZIP_MEMBERS = 4096
MAX_ZIP_TOTAL = 64 * 1024 * 1024
MAX_ZIP_MEMBER = 16 * 1024 * 1024
MAX_ZIP_RATIO = 100
MAX_XML_ELEMENTS = 1_000_000
MAX_XML_DEPTH = 128
MAX_ROWS = 100_000
MAX_CELLS = 1_000_000
MAX_SHAPES = 100_000
MAX_PAGES = 2000
CHUNK_SIZE = 64 * 1024

OFFICE = {
    ".docx": ("word/document.xml", "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
              "http://schemas.openxmlformats.org/wordprocessingml/2006/main}document"),
    ".xlsx": ("xl/workbook.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
              "http://schemas.openxmlformats.org/spreadsheetml/2006/main}workbook"),
    ".pptx": ("ppt/presentation.xml", "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",
              "http://schemas.openxmlformats.org/presentationml/2006/main}presentation"),
}
MACROS = {".docm", ".dotm", ".xlsm", ".xltm", ".xlam", ".xlsb", ".pptm", ".potm", ".ppsm", ".sldm"}
ERRORS = {
    "INVALID_REQUEST": "Expected JSON containing only extension and base64 document bytes.",
    "EMPTY_INPUT": "The document is empty.",
    "INPUT_TOO_LARGE": "The document exceeds the 20 MiB input limit.",
    "LEGACY_FORMAT": "Legacy .doc/.xls/.ppt files are unsupported; convert to .docx/.xlsx/.pptx first.",
    "MACRO_FORMAT": "Macro-enabled Office files are unsupported; convert to a macro-free format first.",
    "UNSUPPORTED_FORMAT": "Supported extensions are .pdf, .docx, .xlsx and .pptx.",
    "SIGNATURE_MISMATCH": "The document signature does not match its extension.",
    "DEPENDENCY_MISSING": "Parser dependencies are unavailable; ask an administrator to install requirements-documents.txt.",
    "INVALID_DOCUMENT": "The document is damaged, invalid, or unsupported by its parser.",
    "UNSAFE_ARCHIVE": "The Office archive is unsafe or exceeds archive resource limits.",
    "PDF_ENCRYPTED": "Encrypted PDFs are unsupported; decrypt the PDF before retrying.",
    "PDF_NO_TEXT_OCR": "The PDF has no extractable text. Scanned pages require OCR before import; this module does not perform OCR.",
    "NO_TEXT": "The document contains no extractable text.",
    "TEXT_TOO_LARGE": "Extracted text exceeds the 512 Ki character limit; split the document before importing.",
    "DOCUMENT_COMPLEXITY": "The document exceeds parser complexity limits; split it before importing.",
}


class DocumentError(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(ERRORS[code])


class _Discard(io.TextIOBase):
    """Suppress parser diagnostics without buffering user content in memory."""
    def write(self, value):
        return len(value)

    def flush(self):
        pass


class TextCollector:
    def __init__(self):
        self.parts = []
        self.units = 0
        self.has_content = False

    def add(self, value, substantive=True):
        value = value.replace("\x00", "").strip()
        if not value:
            return
        # Reject rather than silently truncate; astral characters consume two JS units.
        if len(value) > MAX_TEXT_CHARS:
            raise DocumentError("TEXT_TOO_LARGE")
        units = len(value.encode("utf-16-le", errors="surrogatepass")) // 2
        self.units += units + (1 if self.parts else 0)
        if self.units > MAX_TEXT_CHARS:
            raise DocumentError("TEXT_TOO_LARGE")
        self.parts.append(value)
        self.has_content = self.has_content or substantive

    def finish(self, empty_code="NO_TEXT"):
        if not self.has_content:
            raise DocumentError(empty_code)
        return "\n".join(self.parts)


def _validate_office(data, extension):
    """Validate metadata AND stream all members for size, CRC, overlap and XML safety.

    No extraction to disk. Reject DTD/entities before any Office library can parse XML.
    External hyperlink relationships may remain as metadata; nothing resolves them.
    """
    main_part, main_type, main_root = OFFICE[extension]
    ct_ns = "http://schemas.openxmlformats.org/package/2006/content-types}"
    rel_ns = "http://schemas.openxmlformats.org/package/2006/relationships}"
    office_rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"
    overrides = []
    main_relationships = []
    xml_elements = 0

    def reject_declaration(*_args):
        raise DocumentError("UNSAFE_ARCHIVE")

    with zipfile.ZipFile(io.BytesIO(data), "r") as archive:
        members = archive.infolist()
        if not members or len(members) > MAX_ZIP_MEMBERS:
            raise DocumentError("UNSAFE_ARCHIVE")
        names = set()
        declared_total = 0
        for member in members:
            name = member.orig_filename
            parts = name.rstrip("/").split("/")
            if (not name or "\x00" in name or "\\" in name or name.startswith("/")
                    or any(part in ("", ".", "..") or ":" in part for part in parts)
                    or name.casefold() in names
                    or stat.S_IFMT(member.external_attr >> 16) == stat.S_IFLNK
                    or member.flag_bits & 1
                    or member.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)):
                raise DocumentError("UNSAFE_ARCHIVE")
            names.add(name.casefold())
            basename = parts[-1].casefold()
            if basename.startswith("vba") or basename.endswith(tuple(MACROS)):
                raise DocumentError("MACRO_FORMAT")
            declared_total += member.file_size
            if (member.file_size > MAX_ZIP_MEMBER or declared_total > MAX_ZIP_TOTAL
                    or member.file_size > max(member.compress_size, 1) * MAX_ZIP_RATIO):
                raise DocumentError("UNSAFE_ARCHIVE")
        required = {"[Content_Types].xml", "_rels/.rels", main_part}
        if not required.issubset({member.filename for member in members}):
            raise DocumentError("INVALID_DOCUMENT")

        actual_total = 0
        for member in members:
            name = member.filename
            parser = None
            depth = 0
            if name.casefold().endswith((".xml", ".rels")):
                parser = expat.ParserCreate(namespace_separator="}")
                parser.StartDoctypeDeclHandler = reject_declaration
                parser.EntityDeclHandler = reject_declaration
                parser.ExternalEntityRefHandler = reject_declaration
                parser.SetParamEntityParsing(expat.XML_PARAM_ENTITY_PARSING_NEVER)

                def start_element(tag, attributes):
                    nonlocal depth, xml_elements
                    depth += 1
                    xml_elements += 1
                    if depth > MAX_XML_DEPTH or xml_elements > MAX_XML_ELEMENTS or len(attributes) > 256:
                        raise DocumentError("DOCUMENT_COMPLEXITY")
                    if depth == 1:
                        expected = {"[Content_Types].xml": ct_ns + "Types", "_rels/.rels": rel_ns + "Relationships",
                                    main_part: main_root}.get(name)
                        if expected is not None and tag != expected:
                            raise DocumentError("INVALID_DOCUMENT")
                    if name == "[Content_Types].xml":
                        content_type = attributes.get("ContentType", "").casefold()
                        if "macroenabled" in content_type or "vba" in content_type:
                            raise DocumentError("MACRO_FORMAT")
                        if tag == ct_ns + "Override" and attributes.get("PartName") == "/" + main_part:
                            overrides.append(attributes.get("ContentType"))
                    if tag == rel_ns + "Relationship":
                        rel_type = attributes.get("Type", "")
                        if "vba" in rel_type.casefold() or "macro" in rel_type.casefold():
                            raise DocumentError("MACRO_FORMAT")
                        if name == "_rels/.rels" and rel_type == office_rel:
                            if attributes.get("TargetMode", "").casefold() == "external":
                                raise DocumentError("UNSAFE_ARCHIVE")
                            main_relationships.append(attributes.get("Target", "").lstrip("/"))
                    # Prevent large merged-cell spans before table libraries expand them.
                    for key, value in attributes.items():
                        local_key = key.rsplit("}", 1)[-1]
                        if local_key in ("gridSpan", "rowSpan") or (tag.rsplit("}", 1)[-1] == "gridSpan" and local_key == "val"):
                            if not value.isdecimal() or int(value) > 1024:
                                raise DocumentError("DOCUMENT_COMPLEXITY")

                def end_element(_tag):
                    nonlocal depth
                    depth -= 1

                parser.StartElementHandler = start_element
                parser.EndElementHandler = end_element
            actual_member = 0
            with archive.open(member, "r") as stream:
                while True:
                    chunk = stream.read(CHUNK_SIZE)
                    if not chunk:
                        break
                    actual_member += len(chunk)
                    actual_total += len(chunk)
                    if (actual_member > MAX_ZIP_MEMBER or actual_total > MAX_ZIP_TOTAL
                            or actual_member > max(member.compress_size, 1) * MAX_ZIP_RATIO):
                        raise DocumentError("UNSAFE_ARCHIVE")
                    if parser is not None:
                        parser.Parse(chunk, False)
            if actual_member != member.file_size:
                raise DocumentError("INVALID_DOCUMENT")
            if parser is not None:
                parser.Parse(b"", True)
        if overrides != [main_type] or main_relationships != [main_part]:
            raise DocumentError("INVALID_DOCUMENT")


def _extract_pdf(data):
    from pypdf import PdfReader
    from pypdf.errors import DependencyError, FileNotDecryptedError

    try:
        reader = PdfReader(io.BytesIO(data), strict=True)
    except (DependencyError, FileNotDecryptedError):
        # Some encrypted PDFs request a crypto backend while constructing the reader.
        # We never decrypt them and do not need that backend merely to reject them.
        raise DocumentError("PDF_ENCRYPTED") from None
    if reader.is_encrypted:
        raise DocumentError("PDF_ENCRYPTED")
    if len(reader.pages) > MAX_PAGES:
        raise DocumentError("DOCUMENT_COMPLEXITY")
    output = TextCollector()
    for page in reader.pages:
        output.add(page.extract_text() or "")
    return output.finish("PDF_NO_TEXT_OCR")


def _extract_docx(data):
    from docx import Document
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    document = Document(io.BytesIO(data))
    cell_count = 0

    def lines(container, depth=0):
        nonlocal cell_count
        if depth > 32:
            raise DocumentError("DOCUMENT_COMPLEXITY")
        for block in container.iter_inner_content():
            if isinstance(block, Paragraph):
                yield block.text
            elif isinstance(block, Table):
                for row in block.rows:
                    cells = row.cells
                    cell_count += len(cells)
                    if cell_count > MAX_CELLS:
                        raise DocumentError("DOCUMENT_COMPLEXITY")
                    yield "\t".join("\n".join(lines(cell, depth + 1)) for cell in cells)

    output = TextCollector()
    for line in lines(document):
        output.add(line)
    return output.finish()


def _extract_xlsx(data):
    from openpyxl import load_workbook

    # Cached values only: never evaluate formulas, preserve VBA, or load external links.
    workbook = load_workbook(io.BytesIO(data), read_only=True, data_only=True, keep_links=False, keep_vba=False)
    output = TextCollector()
    rows_seen = cells_seen = 0
    try:
        for worksheet in workbook.worksheets:
            output.add("[Worksheet: " + worksheet.title + "]", substantive=False)
            # Untrusted dimension metadata must not expand a sparse sheet to 2^34 cells.
            worksheet.reset_dimensions()
            for row in worksheet.iter_rows(values_only=True):
                rows_seen += 1
                cells_seen += len(row)
                if rows_seen > MAX_ROWS or cells_seen > MAX_CELLS:
                    raise DocumentError("DOCUMENT_COMPLEXITY")
                values = []
                for value in row:
                    if value is None:
                        values.append("")
                    elif isinstance(value, (datetime.datetime, datetime.date, datetime.time)):
                        values.append(value.isoformat())
                    else:
                        values.append(str(value))
                output.add("\t".join(values))
    finally:
        workbook.close()
    # Worksheet names alone are not document content.
    return output.finish()


def _extract_pptx(data):
    from pptx import Presentation
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    presentation = Presentation(io.BytesIO(data))
    if len(presentation.slides) > MAX_PAGES:
        raise DocumentError("DOCUMENT_COMPLEXITY")
    output = TextCollector()
    shapes_seen = cells_seen = 0

    def visit(shapes, depth=0):
        nonlocal shapes_seen, cells_seen
        if depth > 32:
            raise DocumentError("DOCUMENT_COMPLEXITY")
        for shape in shapes:
            shapes_seen += 1
            if shapes_seen > MAX_SHAPES:
                raise DocumentError("DOCUMENT_COMPLEXITY")
            if shape.shape_type == MSO_SHAPE_TYPE.GROUP:
                visit(shape.shapes, depth + 1)
            elif shape.has_table:
                for row in shape.table.rows:
                    cells = row.cells
                    cells_seen += len(cells)
                    if cells_seen > MAX_CELLS:
                        raise DocumentError("DOCUMENT_COMPLEXITY")
                    output.add("\t".join(cell.text for cell in cells))
            elif shape.has_text_frame:
                output.add(shape.text_frame.text)

    for number, slide in enumerate(presentation.slides, 1):
        output.add("[Slide " + str(number) + "]", substantive=False)
        visit(slide.shapes)
    return output.finish()


def extract_request(request):
    if not isinstance(request, dict) or set(request) != {"extension", "base64"}:
        raise DocumentError("INVALID_REQUEST")
    extension = request["extension"]
    encoded = request["base64"]
    if not isinstance(extension, str) or not isinstance(encoded, str):
        raise DocumentError("INVALID_REQUEST")
    if extension in {".doc", ".xls", ".ppt"}:
        raise DocumentError("LEGACY_FORMAT")
    if extension in MACROS:
        raise DocumentError("MACRO_FORMAT")
    if extension not in OFFICE and extension != ".pdf":
        raise DocumentError("UNSUPPORTED_FORMAT")
    if len(encoded) > ((MAX_INPUT_BYTES + 2) // 3) * 4:
        raise DocumentError("INPUT_TOO_LARGE")
    try:
        data = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error):
        raise DocumentError("INVALID_REQUEST") from None
    if not data:
        raise DocumentError("EMPTY_INPUT")
    if len(data) > MAX_INPUT_BYTES:
        raise DocumentError("INPUT_TOO_LARGE")
    signature = b"%PDF-" if extension == ".pdf" else b"PK\x03\x04"
    if not data.startswith(signature):
        raise DocumentError("SIGNATURE_MISMATCH")
    try:
        if extension in OFFICE:
            _validate_office(data, extension)
        parsers = {".pdf": _extract_pdf, ".docx": _extract_docx, ".xlsx": _extract_xlsx, ".pptx": _extract_pptx}
        return {"text": parsers[extension](data)}
    except DocumentError:
        raise
    except ImportError:
        raise DocumentError("DEPENDENCY_MISSING") from None
    except RecursionError:
        raise DocumentError("DOCUMENT_COMPLEXITY") from None
    except Exception:
        raise DocumentError("INVALID_DOCUMENT") from None


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise DocumentError("INVALID_REQUEST")
        result[key] = value
    return result


def main():
    # Parser warnings and tracebacks can include user content. Never forward them.
    logging.disable(logging.CRITICAL)
    try:
        raw = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
        if len(raw) > MAX_REQUEST_BYTES:
            raise DocumentError("INPUT_TOO_LARGE")
        try:
            request = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_object)
        except (ValueError, UnicodeError):
            raise DocumentError("INVALID_REQUEST") from None
        with contextlib.redirect_stdout(_Discard()), contextlib.redirect_stderr(_Discard()):
            result = extract_request(request)
        status = 0
    except DocumentError as error:
        result = {"error": {"code": error.code, "message": ERRORS[error.code]}}
        status = 1
    except Exception:
        result = {"error": {"code": "INVALID_DOCUMENT", "message": ERRORS["INVALID_DOCUMENT"]}}
        status = 1
    encoded = json.dumps(result, ensure_ascii=True, separators=(",", ":")).encode("ascii")
    if len(encoded) > MAX_OUTPUT_BYTES:
        encoded = json.dumps({"error": {"code": "TEXT_TOO_LARGE", "message": ERRORS["TEXT_TOO_LARGE"]}}).encode("ascii")
        status = 1
    try:
        sys.stdout.buffer.write(encoded + b"\n")
        sys.stdout.buffer.flush()
    except (BrokenPipeError, OSError):
        return 1
    return status


if __name__ == "__main__":
    sys.exit(main())
