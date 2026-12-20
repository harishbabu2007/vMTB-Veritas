import json
import os
import urllib.error
import urllib.parse
import urllib.request
import uuid

SUPABASE_URL = os.environ["SUPABASE_URL"].rstrip("/")
SUPABASE_ANON_KEY = os.environ["SUPABASE_ANON_KEY"]
SUPABASE_SERVICE_ROLE_KEY = os.environ["SUPABASE_SERVICE_ROLE_KEY"]


def get_header(headers, name):
    if not headers:
        return None
    name = name.lower()
    for key, value in headers.items():
        if key.lower() == name:
            return value
    return None


def valid_uuid(value):
    """Return the canonical lowercase UUID string, or None for anything else."""
    if not isinstance(value, str):
        return None
    try:
        parsed = uuid.UUID(value)
    except (ValueError, AttributeError, TypeError):
        return None
    canonical = str(parsed)
    return canonical if canonical == value.lower() else None


def authenticate(headers):
    auth_header = get_header(headers, "authorization")
    if not auth_header:
        return None, 401
    auth_header = auth_header.strip()
    token = auth_header[7:].strip() if auth_header.lower().startswith("bearer ") else auth_header
    if not token:
        return None, 401
    req = urllib.request.Request(
        f"{SUPABASE_URL}/auth/v1/user",
        headers={
            "Authorization": f"Bearer {token}",
            "apikey": SUPABASE_ANON_KEY,
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            data = json.loads(resp.read())
        user_id = valid_uuid(data.get("id"))
        if not user_id:
            return None, 401
        return user_id, None
    except Exception:
        return None, 401


def service_get(table, params):
    """GET /rest/v1/{table}?{urlencoded params} with the service-role key."""
    query = urllib.parse.urlencode(params)
    req = urllib.request.Request(
        f"{SUPABASE_URL}/rest/v1/{table}?{query}",
        headers={
            "apikey": SUPABASE_SERVICE_ROLE_KEY,
            "Authorization": f"Bearer {SUPABASE_SERVICE_ROLE_KEY}",
            "Accept": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        return json.loads(resp.read().decode("utf-8"))


def case_id_for_request(request_id):
    request_id = valid_uuid(request_id)
    if not request_id:
        return None
    rows = service_get(
        "cases",
        {"select": "id", "request_id": f"eq.{request_id}", "limit": "1"},
    )
    if not rows:
        return None
    return valid_uuid(rows[0].get("id"))


def case_id_for_run(run_id):
    run_id = valid_uuid(run_id)
    if not run_id:
        return None
    rows = service_get(
        "case_pipeline_runs",
        {"select": "case_id", "id": f"eq.{run_id}", "limit": "1"},
    )
    if not rows:
        return None
    return valid_uuid(rows[0].get("case_id"))


def effective_owner_id(user_id):
    """Mirror public.effective_owner_id(): a coordinator acts for their linked clinician."""
    user_id = valid_uuid(user_id)
    if not user_id:
        return None
    rows = service_get(
        "profiles",
        {"select": "linked_clinician_id", "id": f"eq.{user_id}", "limit": "1"},
    )
    if rows:
        linked = valid_uuid(rows[0].get("linked_clinician_id"))
        if linked:
            return linked
    return user_id


def _owns_case(owner_id, case_id):
    rows = service_get(
        "cases",
        {
            "select": "id",
            "id": f"eq.{case_id}",
            "owner_id": f"eq.{owner_id}",
            "limit": "1",
        },
    )
    return bool(rows)


def is_case_owner(user_id, case_id):
    """True if the caller (or the clinician a coordinator acts for) owns the case."""
    case_id = valid_uuid(case_id)
    if not case_id:
        return False
    try:
        owner_id = effective_owner_id(user_id)
        if not owner_id:
            return False
        return _owns_case(owner_id, case_id)
    except Exception:
        return False


def check_case_access(user_id, case_id):
    """Read access: case owner, MTB member, or MTB owner (matches the RLS policies)."""
    case_id = valid_uuid(case_id)
    user_id = valid_uuid(user_id)
    if not case_id or not user_id:
        return False
    try:
        owner_id = effective_owner_id(user_id)
        if not owner_id:
            return False
        if _owns_case(owner_id, case_id):
            return True

        # mtb_cases and mtb_members have no direct FK, so use two plain queries:
        # the MTBs this case is shared with, then a membership row for the caller.
        mtb_rows = service_get(
            "mtb_cases",
            {"select": "mtb_id", "case_id": f"eq.{case_id}"},
        )
        mtb_ids = [valid_uuid(row.get("mtb_id")) for row in mtb_rows]
        mtb_ids = [mtb_id for mtb_id in mtb_ids if mtb_id]
        if not mtb_ids:
            return False

        memberships = service_get(
            "mtb_members",
            {
                "select": "mtb_id",
                "mtb_id": f"in.({','.join(mtb_ids)})",
                "user_id": f"eq.{user_id}",
                "limit": "1",
            },
        )
        if memberships:
            return True

        owned_mtbs = service_get(
            "mtbs",
            {
                "select": "id",
                "id": f"in.({','.join(mtb_ids)})",
                "owner_id": f"eq.{owner_id}",
                "limit": "1",
            },
        )
        return bool(owned_mtbs)
    except Exception:
        return False
