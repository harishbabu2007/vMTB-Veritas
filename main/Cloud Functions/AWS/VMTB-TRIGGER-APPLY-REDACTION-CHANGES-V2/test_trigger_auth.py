"""
Handler auth tests for VMTB-TRIGGER-APPLY-REDACTION-CHANGES-V2 (Supabase calls mocked).
Run with: pytest "main/Cloud Functions/AWS/VMTB-TRIGGER-APPLY-REDACTION-CHANGES-V2/test_trigger_auth.py"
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
os.environ.setdefault("TARGET_FUNCTION_NAME", "VMTB-APPLY-REDACTION-CHANGES-V2")
os.environ.setdefault("SUPABASE_URL", "https://project.supabase.co")
os.environ.setdefault("SUPABASE_ANON_KEY", "anon-key")
os.environ.setdefault("SUPABASE_SERVICE_ROLE_KEY", "service-key")

import auth_helper  # noqa: E402

spec = importlib.util.spec_from_file_location("lambda_function_trigger", os.path.join(HERE, "lambda_function.py"))
lf = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lf)

USER = "11111111-1111-4111-8111-111111111111"
CASE = "22222222-2222-4222-8222-222222222222"
RUN = "44444444-4444-4444-8444-444444444444"


class FakeLambda:
    def __init__(self):
        self.invocations = []

    def invoke(self, **kwargs):
        self.invocations.append(kwargs)


@pytest.fixture
def wired(monkeypatch):
    fake_lambda = FakeLambda()
    monkeypatch.setattr(lf, "lambda_client", fake_lambda)
    state = {"run_lookups": [], "owner_calls": [], "owner": False}

    def fake_case_id(rid):
        state["run_lookups"].append(rid)
        return CASE

    def fake_owner(uid, cid):
        state["owner_calls"].append((uid, cid))
        return state["owner"]

    monkeypatch.setattr(auth_helper, "case_id_for_run", fake_case_id)
    monkeypatch.setattr(auth_helper, "is_case_owner", fake_owner)
    return fake_lambda, state, monkeypatch


def call(headers=None, run_id=RUN):
    return lf.lambda_handler(
        {"headers": headers or {}, "body": json.dumps({"run_id": run_id})},
        None,
    )


def test_no_token_is_401(wired):
    fake_lambda, state, _ = wired
    res = call()
    assert res["statusCode"] == 401
    assert fake_lambda.invocations == []


def test_invalid_run_id_is_400_before_lookup(wired):
    fake_lambda, state, mp = wired
    mp.setattr(auth_helper, "authenticate", lambda headers: (USER, None))
    res = call({"Authorization": "Bearer token"}, run_id="bad;drop table")
    assert res["statusCode"] == 400
    assert state["run_lookups"] == []
    assert fake_lambda.invocations == []


def test_stranger_is_403(wired):
    fake_lambda, state, mp = wired
    mp.setattr(auth_helper, "authenticate", lambda headers: (USER, None))
    res = call({"Authorization": "Bearer token"})
    assert res["statusCode"] == 403
    assert fake_lambda.invocations == []


def test_member_is_403_owner_only(wired):
    fake_lambda, state, mp = wired
    mp.setattr(auth_helper, "authenticate", lambda headers: (USER, None))
    mp.setattr(
        auth_helper,
        "check_case_access",
        lambda *args: (_ for _ in ()).throw(AssertionError("member read check used")),
    )
    res = call({"Authorization": "Bearer token"})
    assert res["statusCode"] == 403
    assert fake_lambda.invocations == []


def test_owner_starts_run(wired):
    fake_lambda, state, mp = wired
    state["owner"] = True
    mp.setattr(auth_helper, "authenticate", lambda headers: (USER, None))
    res = call({"Authorization": "Bearer token"})
    assert res["statusCode"] == 202
    assert state["run_lookups"] == [RUN]
    assert state["owner_calls"] == [(USER, CASE)]
    assert len(fake_lambda.invocations) == 1
    invoked = json.loads(fake_lambda.invocations[0]["Payload"].decode("utf-8"))
    assert json.loads(invoked["body"]) == {"run_id": RUN}
