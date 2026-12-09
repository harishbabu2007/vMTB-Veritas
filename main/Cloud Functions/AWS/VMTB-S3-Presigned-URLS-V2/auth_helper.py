import json
import os
import urllib.error
import urllib.request

SUPABASE_URL = os.environ.get("SUPABASE_URL", "").rstrip("/")
SUPABASE_ANON_KEY = os.environ.get("SUPABASE_ANON_KEY")
SUPABASE_SERVICE_ROLE_KEY = os.environ.get("SUPABASE_SERVICE_ROLE_KEY")

def get_header(headers, name):
    if not headers:
        return None
    name = name.lower()
    for key, value in headers.items():
        if key.lower() == name:
            return value
    return None

def authenticate(headers):
    auth_header = get_header(headers, "authorization")
    if not auth_header:
        return None, 401
    token = auth_header[7:] if auth_header.lower().startswith("bearer ") else auth_header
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
            return data.get("id"), None
    except Exception:
        return None, 401

def _service_get(path):
    req = urllib.request.Request(
        f"{SUPABASE_URL}{path}",
        headers={
            "apikey": SUPABASE_SERVICE_ROLE_KEY,
            "Authorization": f"Bearer {SUPABASE_SERVICE_ROLE_KEY}",
            "Accept": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        return json.loads(resp.read().decode("utf-8"))

def check_case_access(user_id, case_id):
    """True if the caller is the case owner or a member of an MTB the case is shared with."""
    if not case_id or not user_id:
        return False
    try:
        # 1) Case owner?
        rows = _service_get(f"/rest/v1/cases?id=eq.{case_id}&owner_id=eq.{user_id}&select=id&limit=1")
        if rows:
            return True

        # 2) Member of an MTB the case is in?
        #    mtb_cases links cases → MTBs; mtb_members links users → MTBs.
        rows = _service_get(
            f"/rest/v1/mtb_cases?case_id=eq.{case_id}"
            f"&select=mtb_id,mtb_members(user_id)"
            f"&mtb_members.user_id=eq.{user_id}&limit=1"
        )
        return bool(rows)
    except Exception:
        return False
