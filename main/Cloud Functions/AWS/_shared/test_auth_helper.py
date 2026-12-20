"""
Unit tests for auth_helper's Supabase auth, SQL-parity owner checks, and
two-query MTB membership check. No network: urllib.request.urlopen is mocked.

Run with: pytest "main/Cloud Functions/AWS/_shared/test_auth_helper.py"
"""
import json
import os
import sys
import urllib.error
import urllib.parse

import pytest

os.environ.setdefault("SUPABASE_URL", "https://project.supabase.co")
os.environ.setdefault("SUPABASE_ANON_KEY", "anon-key")
os.environ.setdefault("SUPABASE_SERVICE_ROLE_KEY", "service-key")

sys.path.insert(0, os.path.dirname(__file__))

import auth_helper  # noqa: E402

USER = "11111111-1111-4111-8111-111111111111"
OWNER = "22222222-2222-4222-8222-222222222222"
COORD = "33333333-3333-4333-8333-333333333333"
CASE = "44444444-4444-4444-8444-444444444444"
REQ = "55555555-5555-4555-8555-555555555555"
RUN = "66666666-6666-4666-8666-666666666666"
MTB1 = "77777777-7777-4777-8777-777777777777"
MTB2 = "88888888-8888-4888-8888-888888888888"


class FakeResponse:
    def __init__(self, payload):
        self.payload = payload

    def read(self):
        return json.dumps(self.payload).encode("utf-8")

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


@pytest.fixture
def supabase(monkeypatch):
    state = {"requests": [], "responses": {}}

    def fake_urlopen(req, timeout=None):
        parsed = urllib.parse.urlsplit(req.full_url)
        params = {key: values[0] for key, values in urllib.parse.parse_qs(parsed.query).items()}
        record = {"path": parsed.path, "params": params, "url": req.full_url}
        state["requests"].append(record)
        handler = state["responses"].get(parsed.path, [])
        result = handler(record) if callable(handler) else handler
        if isinstance(result, Exception):
            raise result
        return FakeResponse(result)

    monkeypatch.setattr(auth_helper.urllib.request, "urlopen", fake_urlopen)
    return state


def requests_for(supabase, path):
    return [req for req in supabase["requests"] if req["path"] == path]


def test_valid_uuid_accepts_canonical_only():
    assert auth_helper.valid_uuid(USER) == USER
    assert auth_helper.valid_uuid(USER.upper()) == USER
    for bad in ("", None, "not-a-uuid", USER + " or 1=1", USER + " "):
        assert auth_helper.valid_uuid(bad) is None


def test_authenticate_missing_header_is_401_without_network(supabase):
    assert auth_helper.authenticate({}) == (None, 401)
    assert supabase["requests"] == []


def test_authenticate_valid_token_returns_user(supabase):
    supabase["responses"]["/auth/v1/user"] = {"id": USER}
    assert auth_helper.authenticate({"Authorization": "Bearer token"}) == (USER, None)
    assert supabase["requests"][0]["path"] == "/auth/v1/user"


def test_authenticate_invalid_token_is_401(supabase):
    supabase["responses"]["/auth/v1/user"] = urllib.error.HTTPError(
        "https://project.supabase.co/auth/v1/user", 401, "Unauthorized", {}, None
    )
    assert auth_helper.authenticate({"Authorization": "Bearer bad"}) == (None, 401)


def test_case_lookups_reject_bad_ids_without_querying(supabase):
    assert auth_helper.case_id_for_request("bad&select=*") is None
    assert auth_helper.case_id_for_run("not-a-uuid") is None
    assert auth_helper.is_case_owner(USER, "1 or 1=1") is False
    assert auth_helper.check_case_access(USER, "not-a-uuid") is False
    assert supabase["requests"] == []


def test_case_lookups_urlencode_valid_ids(supabase):
    supabase["responses"]["/rest/v1/cases"] = [{"id": CASE}]
    supabase["responses"]["/rest/v1/case_pipeline_runs"] = [{"case_id": CASE}]

    assert auth_helper.case_id_for_request(REQ) == CASE
    cases_req = requests_for(supabase, "/rest/v1/cases")[-1]
    assert cases_req["params"]["request_id"] == f"eq.{REQ}"
    assert cases_req["params"]["select"] == "id"

    assert auth_helper.case_id_for_run(RUN) == CASE
    runs_req = requests_for(supabase, "/rest/v1/case_pipeline_runs")[-1]
    assert runs_req["params"] == {"select": "case_id", "id": f"eq.{RUN}", "limit": "1"}


def test_owner_check_honors_effective_owner_for_coordinator(supabase):
    supabase["responses"]["/rest/v1/profiles"] = lambda req: [
        {"linked_clinician_id": OWNER if req["params"].get("id") == f"eq.{COORD}" else None}
    ]
    supabase["responses"]["/rest/v1/cases"] = lambda req: (
        [{"id": CASE}] if req["params"].get("owner_id") == f"eq.{OWNER}" else []
    )

    assert auth_helper.is_case_owner(COORD, CASE) is True
    assert auth_helper.is_case_owner(USER, CASE) is False
    cases_req = requests_for(supabase, "/rest/v1/cases")[0]
    assert cases_req["params"]["owner_id"] == f"eq.{OWNER}"


def test_member_check_uses_two_plain_queries(supabase):
    supabase["responses"]["/rest/v1/profiles"] = [{"linked_clinician_id": None}]
    supabase["responses"]["/rest/v1/cases"] = []
    supabase["responses"]["/rest/v1/mtb_cases"] = [
        {"mtb_id": MTB1},
        {"mtb_id": MTB2},
    ]
    supabase["responses"]["/rest/v1/mtb_members"] = lambda req: (
        [{"mtb_id": MTB1}]
        if req["params"].get("user_id") == f"eq.{USER}"
        and MTB1 in req["params"].get("mtb_id", "")
        else []
    )

    assert auth_helper.check_case_access(USER, CASE) is True

    mtb_cases_req = requests_for(supabase, "/rest/v1/mtb_cases")[0]
    assert mtb_cases_req["params"] == {"select": "mtb_id", "case_id": f"eq.{CASE}"}
    assert "mtb_members(" not in mtb_cases_req["url"]

    members_req = requests_for(supabase, "/rest/v1/mtb_members")[0]
    assert members_req["params"] == {
        "select": "mtb_id",
        "mtb_id": f"in.({MTB1},{MTB2})",
        "user_id": f"eq.{USER}",
        "limit": "1",
    }


def test_stranger_denied_and_mtb_owner_allowed(supabase):
    supabase["responses"]["/rest/v1/profiles"] = [{"linked_clinician_id": None}]
    supabase["responses"]["/rest/v1/cases"] = []
    supabase["responses"]["/rest/v1/mtb_cases"] = [{"mtb_id": MTB1}]
    supabase["responses"]["/rest/v1/mtb_members"] = []
    supabase["responses"]["/rest/v1/mtbs"] = lambda req: (
        [{"id": MTB1}] if req["params"].get("owner_id") == f"eq.{USER}" else []
    )

    assert auth_helper.check_case_access(USER, CASE) is True


def test_stranger_without_membership_is_denied(supabase):
    supabase["responses"]["/rest/v1/profiles"] = [{"linked_clinician_id": None}]
    supabase["responses"]["/rest/v1/cases"] = []
    supabase["responses"]["/rest/v1/mtb_cases"] = [{"mtb_id": MTB1}]
    supabase["responses"]["/rest/v1/mtb_members"] = []
    supabase["responses"]["/rest/v1/mtbs"] = []

    assert auth_helper.check_case_access(USER, CASE) is False
