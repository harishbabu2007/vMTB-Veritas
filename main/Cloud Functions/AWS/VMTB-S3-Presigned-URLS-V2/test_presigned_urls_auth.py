"""
Handler auth tests for VMTB-S3-Presigned-URLS-V2 (new case, login-only; no case check).
Run with: pytest "main/Cloud Functions/AWS/VMTB-S3-Presigned-URLS-V2/test_presigned_urls_auth.py"
"""
import importlib.util
import json
import os
import sys
import uuid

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

spec = importlib.util.spec_from_file_location("lambda_function_presigned_upload", os.path.join(HERE, "lambda_function.py"))
lf = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lf)

USER = "11111111-1111-4111-8111-111111111111"


class FakeS3:
    def generate_presigned_post(self, **kwargs):
        return {"url": "https://upload.example", "fields": {"key": kwargs["Key"]}}


@pytest.fixture(autouse=True)
def fake_s3(monkeypatch):
    monkeypatch.setattr(lf, "s3", FakeS3())


def call(headers=None):
    return lf.lambda_handler({"headers": headers or {}}, None)


def test_no_token_is_401():
    assert call()["statusCode"] == 401


def test_invalid_token_is_401(monkeypatch):
    monkeypatch.setattr(auth_helper, "authenticate", lambda headers: (None, 401))
    assert call({"Authorization": "Bearer bad"})["statusCode"] == 401


def test_authenticated_user_gets_new_upload_url(monkeypatch):
    monkeypatch.setattr(auth_helper, "authenticate", lambda headers: (USER, None))
    res = call({"Authorization": "Bearer token"})
    assert res["statusCode"] == 200
    data = json.loads(res["body"])
    request_id = data["request_id"]
    assert str(uuid.UUID(request_id)) == request_id
    assert data["upload"]["prefix"] == f"uploads/{request_id}/data/"
