"""
Marker hygiene for untrusted prompt input (PR #105 review round, issue #96).

Anything interpolated into a prompt has to be neutralised if it imitates our
BEGIN/END UNTRUSTED ... DATA delimiters — otherwise a document (or the typed
"Your data" box) can close the data block early and write free text into the
trusted part of the prompt, which is exactly the injection the delimiters are
there to stop. Two layers, both required by the review:

1. strip_marker_lines() drops every marker-like line from untrusted input
   before it is formatted into a prompt;
2. new_marker_id() mints a fresh random id per prompt build, and the prompt
   states that only delimiters carrying *that* id count — a leftover or
   pre-guessed fake delimiter without the id is just content.

Canonical source of this file. It is duplicated verbatim into each Lambda
folder that needs it (VMTB-EXTRACT-SUMMARIZE-V2, VMTB-OCR2ANO-V2) for the
same reason as redaction_core.py: those are container-image Lambdas built
independently, each with its own folder-scoped Dockerfile build context and
no shared tooling to put a common module in.

Deliberately stdlib-only, with no boto3/PIL import, so unit tests can import
it on a machine with none of the Lambda dependencies installed.
"""
import re
import secrets

# A line is marker-like when it:
#   1. names a BEGIN/END UNTRUSTED block in any case or decoration
#      ("===== END UNTRUSTED DOCUMENT DATA =====", "end untrusted transcript data id=x"),
#   2. opens with decoration characters and talks about a begin/end/data/marker
#      boundary ("=== END OF DATA ===", "----- BEGIN BLOCK -----"), or
#   3. is nothing but decoration characters ("=====", "-----"), which is how
#      our own delimiters start and the easiest thing to copy.
_UNTRUSTED_TOKENS = re.compile(
    r"(?i)\b(?:begin|end)\b.*\buntrusted\b|\buntrusted\b.*\b(?:begin|end)\b"
)
_LEADING_DECO = re.compile(r"^\s*[=~*_#>-]{3,}")
_BOUNDARY_WORDS = re.compile(r"(?i)\b(?:begin|end|data|marker|content|block)\b")
_ONLY_DECO = re.compile(r"^\s*[=~*_#>-]{3,}\s*$")


def is_marker_like(line: str) -> bool:
    """True when a line could be mistaken for one of our data delimiters."""
    if _UNTRUSTED_TOKENS.search(line):
        return True
    if _ONLY_DECO.match(line):
        return True
    if _LEADING_DECO.match(line) and _BOUNDARY_WORDS.search(line):
        return True
    return False


def strip_marker_lines(text: str) -> str:
    """Remove every marker-like line from untrusted text.

    Applied to document text, additional/typed data, OCR lines headed for the
    PII classifier, and the transcript (which carries speaker names inline) —
    i.e. every untrusted string before it enters a prompt. Dropping a whole
    line is deliberate: it is the only way to guarantee no half-marker
    survives, and the cost (losing a separator line or one hostile utterance)
    is acceptable.
    """
    if not text:
        return text
    return "\n".join(line for line in text.split("\n") if not is_marker_like(line))


def new_marker_id() -> str:
    """Random id for one prompt build's real delimiters."""
    return secrets.token_hex(4)
