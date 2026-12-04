"""
Unit tests for document_listing.plan_documents — pure logic, no AWS — and
for s3_keys build/parse round-trips (the single source of the S3 key layout,
issue #72).

Run with: pytest "main/Cloud Functions/AWS/VMTB-EXTRACT-SUMMARIZE-V2/test_document_listing.py"
"""
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))

from document_listing import plan_documents
import s3_keys

R = "req"
D = f"uploads/{R}/data/"
O = f"uploads/{R}/originals/"
ANO = s3_keys.ANONYMIZED_PREFIX
DEL = s3_keys.DELETE_PREFIX


def test_first_run_uses_data_pages_in_page_order():
    data = [D + "a/page_1.png", D + "a/page_0.png", D + "a/page_10.png", D + "notes.txt"]
    assert plan_documents(R, data, []) == {
        "a": [D + "a/page_0.png", D + "a/page_1.png", D + "a/page_10.png"],
    }


def test_finished_documents_use_originals():
    data = [D + f"{ANO}a.pdf", D + f"{ANO}b.pdf"]
    originals = [O + "a/page_0.png", O + "b/page_0.png", O + "b/page_1.png"]
    assert plan_documents(R, data, originals) == {
        "a": [O + "a/page_0.png"],
        "b": [O + "b/page_0.png", O + "b/page_1.png"],
    }


def test_deleted_document_is_excluded_even_though_originals_remain():
    data = [D + f"{ANO}a.pdf", D + f"{DEL}{ANO}b.pdf"]
    originals = [O + "a/page_0.png", O + "b/page_0.png"]
    assert plan_documents(R, data, originals) == {"a": [O + "a/page_0.png"]}


def test_new_upload_mid_conversion_does_not_drop_finished_documents():
    data = [D + f"{ANO}a.pdf", D + "new/page_0.png"]
    originals = [O + "a/page_0.png"]
    assert plan_documents(R, data, originals) == {
        "a": [O + "a/page_0.png"],
        "new": [D + "new/page_0.png"],
    }


def test_legacy_prefixed_rerun_folder_maps_to_unprefixed_name():
    data = [D + f"{ANO}a/page_0.png"]
    assert plan_documents(R, data, [O + "a/page_0.png"]) == {"a": [D + f"{ANO}a/page_0.png"]}


def test_document_without_any_pages_is_skipped():
    assert plan_documents(R, [D + f"{ANO}gone.pdf"], []) == {}


def test_database_removals_win_over_live_s3_files():
    data = [D + f"{ANO}a.pdf", D + f"{ANO}b.pdf", D + "c/page_0.png"]
    originals = [O + "a/page_0.png", O + "b/page_0.png"]
    assert plan_documents(R, data, originals, removed={"b", "c"}) == {"a": [O + "a/page_0.png"]}


def test_ignores_non_page_and_deeply_nested_keys():
    data = [D + "a/page_0.png", D + "a/thumb.png", D + "a/x/page_1.png"]
    assert plan_documents(R, data, []) == {"a": [D + "a/page_0.png"]}


# ---------------------------------------------------------------------------
# s3_keys: build/parse round-trips (issue #72 — one module, one layout)
# ---------------------------------------------------------------------------

def test_s3_keys_roundtrip_original():
    key = s3_keys.original_key(R, "Doc.pdf")
    assert key == D + "Doc.pdf"
    assert s3_keys.parse_key(key) == (s3_keys.KIND_ORIGINAL, "Doc.pdf")


def test_s3_keys_roundtrip_anonymized():
    key = s3_keys.anonymized_key(R, "Doc")
    assert key == D + f"{ANO}Doc.pdf"
    assert s3_keys.parse_key(key) == (s3_keys.KIND_ANONYMIZED, "Doc")
    assert s3_keys.anonymized_filename("Doc") == f"{ANO}Doc.pdf"


def test_s3_keys_roundtrip_deleted():
    # A soft-deleted file keeps its pre-delete name, ANO_ prefixed or not.
    for name in ("Doc.pdf", f"{ANO}Doc.pdf"):
        key = s3_keys.deleted_key(R, name)
        assert key == D + f"{DEL}{name}"
        assert s3_keys.parse_key(key) == (s3_keys.KIND_DELETED, name)


def test_s3_keys_roundtrip_page_folder():
    key = s3_keys.pages_prefix(R, "Doc") + "page_3.png"
    assert key == D + "Doc/page_3.png"
    assert s3_keys.parse_key(key) == (s3_keys.KIND_PAGE, "Doc")
    assert s3_keys.page_image_number("page_3.png") == 3
    assert s3_keys.extract_page_number("page_3.png") == 3


def test_s3_keys_parse_originals_and_versions():
    originals = s3_keys.originals_item_prefix(R, "Doc") + "page_0.png"
    assert originals == O + "Doc/page_0.png"
    assert s3_keys.parse_key(originals) == (s3_keys.KIND_ORIGINAL_PAGE, "Doc")
    version = f"{s3_keys.versions_prefix(R)}Doc/g2-abc123.pdf"
    assert s3_keys.parse_key(version) == (s3_keys.KIND_VERSION, "Doc")


def test_s3_keys_parse_rejects_non_page_and_unknown_keys():
    thumb = D + "Doc/thumb.png"
    deep = D + "Doc/x/page_1.png"
    assert s3_keys.parse_key(thumb) == (s3_keys.KIND_OTHER, thumb)
    assert s3_keys.parse_key(deep) == (s3_keys.KIND_OTHER, deep)
    assert s3_keys.parse_key("results/ocr_full.json") == (s3_keys.KIND_OTHER, "results/ocr_full.json")
    # A DELETE_ rename of an ANO_ PDF still parses as deleted, not anonymized.
    deleted_anon = D + f"{DEL}{ANO}Doc.pdf"
    assert s3_keys.parse_key(deleted_anon) == (s3_keys.KIND_DELETED, f"{ANO}Doc.pdf")


def test_s3_keys_item_name_and_page_number_helpers():
    assert s3_keys.item_name(f"{ANO}SomeDoc.pdf") == "SomeDoc"
    assert s3_keys.item_name("SomeDoc.pdf") == "SomeDoc"
    assert s3_keys.strip_anonymized(f"{ANO}Doc") == "Doc"
    assert s3_keys.strip_anonymized("Doc") == "Doc"
    assert s3_keys.extract_page_number("page_12.png") == 12
    assert s3_keys.extract_page_number("unrelated.png") == 0
    assert s3_keys.page_image_number("unrelated.png") is None
