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

def check_case_access(user_id, case_id):
    if not case_id or not user_id:
        return False
    # Using service role key for DB query
    query = f"/rest/v1/cases?id=eq.{case_id}&or=(owner_id.eq.{user_id},mtb_members.cs.{{%22{user_id}%22}})"
    req = urllib.request.Request(
        f"{SUPABASE_URL}{query}",
        headers={
            "apikey": SUPABASE_SERVICE_ROLE_KEY,
            "Authorization": f"Bearer {SUPABASE_SERVICE_ROLE_KEY}",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            data = json.loads(resp.read())
            return len(data) > 0
    except Exception:
        return False
