"""
Handler auth tests for VMTB-S3-PRESIGNED-URLS_4_UPLOAD_NEW_DOCUMENTS_V2 (Supabase calls mocked).
Run with: pytest "main/Cloud Functions/AWS/VMTB-S3-PRESIGNED-URLS_4_UPLOAD_NEW_DOCUMENTS_V2/test_upload_new_docs_auth.py"
"""
import importlib.util
import json
import os
import sys

import pytest

HERE = os.path.dirname(__file__)
sys.path.insert(0, HERE)
os.environ.setdefault("AWS_ACCESS_KEY_ID", "testing")
os.environ.setdefault("AWS_SECRET_ACCESS_KEY", "testing")
os.environ.setdefault("AWS_DEFAULT_REGION", "ap-south-1")
os.environ.setdefault("BUCKET_NAME", "test-bucket")
os.environ.setdefault("SUPABASE_URL", "https://project.supabase.co")
os.environ.setdefault("SUPABASE_ANON_KEY", "anon-key")
os.environ.setdefault("SUPABASE_SERVICE_ROLE_KEY", "service-key")

import auth_helper  # noqa: E402

spec = importlib.util.spec_from_file_location("lambda_function_upload_new_docs", os.path.join(HERE, "lambda_function.py"))
lf = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lf)

USER = "11111111-1111-4111-8111-111111111111"
CASE = "22222222-2222-4222-8222-222222222222"
REQ = "33333333-3333-4333-8333-333333333333"


class FakeS3:
    def generate_presigned_post(self, **kwargs):
        return {"url": "https://upload.example", "fields": {"key": kwargs["Key"]}}


@pytest.fixture
def wired(monkeypatch):
    monkeypatch.setattr(lf, "s3", FakeS3())
    state = {"lookups": [], "owner_calls": [], "owner": False}

    def fake_case_id(rid):
        state["lookups"].append(rid)
        return CASE

    def fake_owner(uid, cid):
        state["owner_calls"].append((uid, cid))
        return state["owner"]

    monkeypatch.setattr(auth_helper, "case_id_for_request", fake_case_id)
    monkeypatch.setattr(auth_helper, "is_case_owner", fake_owner)
    return state, monkeypatch


def call(headers=None, request_id=REQ):
    return lf.lambda_handler(
        {"headers": headers or {}, "body": json.dumps({"request_id": request_id})},
        None,
    )


def test_no_token_is_401(wired):
    state, _ = wired
    res = call()
    assert res["statusCode"] == 401
    assert state["lookups"] == []


def test_stranger_is_403(wired):
    state, mp = wired
    mp.setattr(auth_helper, "authenticate", lambda headers: (USER, None))
    res = call({"Authorization": "Bearer token"})
    assert res["statusCode"] == 403


def test_member_is_403_owner_only(wired):
    state, mp = wired
    mp.setattr(auth_helper, "authenticate", lambda headers: (USER, None))
    mp.setattr(
        auth_helper,
        "check_case_access",
        lambda *args: (_ for _ in ()).throw(AssertionError("member read check used")),
    )
    res = call({"Authorization": "Bearer token"})
    assert res["statusCode"] == 403


def test_owner_can_add_documents(wired):
    state, mp = wired
    state["owner"] = True
    mp.setattr(auth_helper, "authenticate", lambda headers: (USER, None))
    res = call({"Authorization": "Bearer token"})
    assert res["statusCode"] == 200
    data = json.loads(res["body"])
    assert data["request_id"] == REQ
    assert data["upload"]["prefix"] == f"uploads/{REQ}/data/"
    assert state["lookups"] == [REQ]
    assert state["owner_calls"] == [(USER, CASE)]


def test_invalid_request_id_is_400(wired):
    state, mp = wired
    mp.setattr(auth_helper, "authenticate", lambda headers: (USER, None))
    res = call({"Authorization": "Bearer token"}, request_id="not-a-uuid")
    assert res["statusCode"] == 400
    assert state["lookups"] == []
