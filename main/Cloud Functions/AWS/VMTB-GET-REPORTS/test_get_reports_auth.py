"""
Handler auth tests for VMTB-GET-REPORTS (Supabase calls mocked).
Run with: pytest "main/Cloud Functions/AWS/VMTB-GET-REPORTS/test_get_reports_auth.py"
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

spec = importlib.util.spec_from_file_location("lambda_function_get_reports", os.path.join(HERE, "lambda_function.py"))
lf = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lf)

USER = "11111111-1111-4111-8111-111111111111"
CASE = "22222222-2222-4222-8222-222222222222"
REQ = "33333333-3333-4333-8333-333333333333"


class FakePaginator:
    def paginate(self, **kwargs):
        return []


class FakeS3:
    def get_paginator(self, name):
        assert name == "list_objects_v2"
        return FakePaginator()


@pytest.fixture
def wired(monkeypatch):
    monkeypatch.setattr(lf, "s3", FakeS3())
    monkeypatch.setattr(auth_helper, "case_id_for_request", lambda rid: CASE)
    monkeypatch.setattr(auth_helper, "service_get", lambda table, params: [])
    return monkeypatch


def call(query, headers=None):
    return lf.lambda_handler(
        {"headers": headers or {}, "queryStringParameters": query},
        None,
    )


def test_no_token_is_401(wired):
    res = call({"request_id": REQ})
    assert res["statusCode"] == 401


def test_stranger_is_403(wired):
    wired.setattr(auth_helper, "authenticate", lambda headers: (USER, None))
    wired.setattr(auth_helper, "check_case_access", lambda uid, cid: False)
    res = call({"request_id": REQ}, {"Authorization": "Bearer token"})
    assert res["statusCode"] == 403


def test_member_can_read(wired):
    wired.setattr(auth_helper, "authenticate", lambda headers: (USER, None))
    checked = []
    wired.setattr(auth_helper, "check_case_access", lambda uid, cid: checked.append((uid, cid)) or True)
    res = call({"request_id": REQ}, {"Authorization": "Bearer token"})
    assert res["statusCode"] == 200
    assert json.loads(res["body"])["files"] == []
    assert checked == [(USER, CASE)]


def test_owner_can_read(wired):
    wired.setattr(auth_helper, "authenticate", lambda headers: (USER, None))
    wired.setattr(auth_helper, "check_case_access", lambda uid, cid: True)
    res = call({"request_id": REQ}, {"Authorization": "Bearer token"})
    assert res["statusCode"] == 200


def test_invalid_request_id_is_400(wired):
    wired.setattr(auth_helper, "authenticate", lambda headers: (USER, None))
    res = call({"request_id": "not-a-uuid"}, {"Authorization": "Bearer token"})
    assert res["statusCode"] == 400
