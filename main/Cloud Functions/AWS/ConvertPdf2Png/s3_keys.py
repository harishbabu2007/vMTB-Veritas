"""
Single source of truth for the document pipeline's S3 key layout and the
magic prefixes embedded in object names (issue #72).

Canonical source of this file. Like redaction_core.py, it is duplicated
verbatim into each Lambda folder that needs it (VMTB-OCR2ANO-V2,
VMTB-APPLY-REDACTION-CHANGES-V2, VMTB-EXTRACT-SUMMARIZE-V2,
VMTB-GET-REPORTS, VMTB-GET-ORIGINALS-V2, VMTB-DELETE-OBJECT,
ConvertPdf2Png) because those Lambdas are built independently, each with
its own Dockerfile/zip scoped to its own folder — there is no existing
build tooling in this repo that assembles a shared context across sibling
Lambda folders. If a real shared-layer/build-context mechanism gets added
later, this duplication can be collapsed. Until then:
**any change here must be copied into every one of those folders.**

Stdlib-only on purpose: it must import cleanly in unit tests and in zip
Lambdas that bundle nothing but boto3 (VMTB-GET-REPORTS,
VMTB-GET-ORIGINALS-V2, VMTB-DELETE-OBJECT) — never import AWS clients,
PIL or supabase here.

The layout itself (also documented in docs/DOCUMENT_AI_PIPELINE.md):

    uploads/{request_id}/data/<filename>            raw upload
    uploads/{request_id}/data/{folder}/page_N.png   in-progress page images
    uploads/{request_id}/data/ANO_<name>.pdf        finished anonymized PDF
    uploads/{request_id}/data/DELETE_<filename>     soft-deleted (renamed)
    uploads/{request_id}/originals/<name>/page_N.png  retained unredacted pages
    uploads/{request_id}/versions/<name>/gN-<id>.pdf  immutable version copies

State must never be re-derived by re-parsing names in ad-hoc code: build
keys with the helpers below, or classify them with parse_key().
"""
import re

BASE_PREFIX = "uploads"
ANONYMIZED_PREFIX = "ANO_NNCMFAGSSS_22246_"
DELETE_PREFIX = "DELETE_NNCMFAGSSS_22246_"

_PAGE_IMAGE_RE = re.compile(r"page_(\d+)\.png")
_PAGE_RE = re.compile(r"page_(\d+)")


# ---------------------------------------------------------------------------
# Layout builders
# ---------------------------------------------------------------------------
def data_prefix(request_id):
    """uploads/{request_id}/data/ — every raw file and finished PDF."""
    return f"{BASE_PREFIX}/{request_id}/data/"


def originals_prefix(request_id):
    """uploads/{request_id}/originals/ — retained unredacted page images."""
    return f"{BASE_PREFIX}/{request_id}/originals/"


def versions_prefix(request_id):
    """uploads/{request_id}/versions/ — immutable per-version PDF copies."""
    return f"{BASE_PREFIX}/{request_id}/versions/"


def original_key(request_id, filename):
    """Key of a file directly under data/ (a raw upload or a soft-deleted name's target)."""
    return f"{data_prefix(request_id)}{filename}"


def pages_prefix(request_id, folder):
    """Prefix of a document's in-progress page-image folder under data/."""
    return f"{data_prefix(request_id)}{folder}/"


def originals_item_prefix(request_id, item_name):
    """Prefix of one document's retained unredacted pages under originals/."""
    return f"{originals_prefix(request_id)}{item_name}/"


def anonymized_filename(document_name):
    """Bare filename of a finished anonymized PDF (no key)."""
    return f"{ANONYMIZED_PREFIX}{document_name}.pdf"


def anonymized_key(request_id, document_name):
    """Key of a finished anonymized PDF: data/ANO_{document_name}.pdf."""
    return original_key(request_id, anonymized_filename(document_name))


def deleted_key(request_id, filename):
    """Key a file is renamed to when soft-deleted (never actually deleted)."""
    return original_key(request_id, f"{DELETE_PREFIX}{filename}")


# ---------------------------------------------------------------------------
# Parsing
# ---------------------------------------------------------------------------
def strip_anonymized(name):
    """Remove a leading ANONYMIZED_PREFIX if present (folders may carry it too)."""
    return name[len(ANONYMIZED_PREFIX):] if name.startswith(ANONYMIZED_PREFIX) else name


def item_name(filename):
    """
    Strip the ANONYMIZED_PREFIX and .pdf extension from a filename as
    returned by VMTB-GET-REPORTS (e.g. 'ANO_NNCMFAGSSS_22246_SomeDoc.pdf')
    to recover the bare item name used as the DB `document_name` value and
    for locating S3 objects under the originals/ and versions/ prefixes.
    """
    name = strip_anonymized(filename)
    if name.lower().endswith(".pdf"):
        name = name[:-4]
    return name


def extract_page_number(name):
    """Integer page number from 'page_3.png' etc. Defaults to 0 (sort key)."""
    match = _PAGE_RE.search(name)
    return int(match.group(1)) if match else 0


def page_image_number(name):
    """
    Page number iff name is exactly a page image ('page_3.png'); None
    otherwise. Stricter than extract_page_number, for filtering.
    """
    match = _PAGE_IMAGE_RE.fullmatch(name)
    return int(match.group(1)) if match else None


# parse_key kinds. A key is classified by what it IS in the pipeline, not by
# where it happens to sit today.
KIND_ORIGINAL = "original"            # data/<filename> — raw upload
KIND_ANONYMIZED = "anonymized"        # data/ANO_<name>.pdf — finished document
KIND_DELETED = "deleted"              # data/DELETE_<filename> — soft-deleted
KIND_PAGE = "page"                    # data/<folder>/page_N.png — in-progress
KIND_ORIGINAL_PAGE = "original_page"  # originals/<name>/page_N.png
KIND_VERSION = "version"              # versions/<name>/gN-<id>.pdf
KIND_OTHER = "other"                  # anything else (results/, malformed, …)


def parse_key(key):
    """
    Classify any pipeline key as (kind, name).

    name is the state-bearing part, with prefixes removed:
      ('anonymized', 'SomeDoc')   for data/ANO_SomeDoc.pdf
      ('original', 'SomeDoc.pdf') for a raw upload under data/
      ('deleted', 'SomeDoc.pdf')  for data/DELETE_SomeDoc.pdf (name is the
                                  pre-delete filename, possibly itself ANO_)
      ('page', 'SomeDoc')         for data/SomeDoc/page_0.png — page number
                                  via page_image_number()
      ('original_page', 'SomeDoc') for originals/SomeDoc/page_0.png
      ('version', 'SomeDoc')      for versions/SomeDoc/g2-….pdf
      ('other', key)              for anything outside the layout above

    Round-trips with the builders: parse_key(anonymized_key(r, n)) ==
    ('anonymized', n), parse_key(deleted_key(r, f)) == ('deleted', f), etc.
    """
    if not key.startswith(BASE_PREFIX + "/"):
        return (KIND_OTHER, key)
    parts = key[len(BASE_PREFIX) + 1:].split("/")
    if len(parts) < 2 or not parts[0] or not parts[1]:
        return (KIND_OTHER, key)
    area = parts[1]

    if area == "data":
        tail = "/".join(parts[2:])
        if not tail:
            return (KIND_OTHER, key)
        if "/" in tail:  # data/{folder}/… — only exact page images count
            folder, _, filename = tail.partition("/")
            if "/" in filename or page_image_number(filename) is None:
                return (KIND_OTHER, key)
            return (KIND_PAGE, folder)
        if tail.startswith(DELETE_PREFIX):
            return (KIND_DELETED, tail[len(DELETE_PREFIX):])
        if tail.startswith(ANONYMIZED_PREFIX) and tail.lower().endswith(".pdf"):
            return (KIND_ANONYMIZED, item_name(tail))
        return (KIND_ORIGINAL, tail)

    if area == "originals":
        if len(parts) == 4 and parts[2] and page_image_number(parts[3]) is not None:
            return (KIND_ORIGINAL_PAGE, parts[2])
        return (KIND_OTHER, key)

    if area == "versions":
        if len(parts) >= 3 and parts[2]:
            return (KIND_VERSION, parts[2])
        return (KIND_OTHER, key)

    return (KIND_OTHER, key)
