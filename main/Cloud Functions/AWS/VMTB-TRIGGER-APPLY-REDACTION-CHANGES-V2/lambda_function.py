import json
import os

import boto3

import auth_helper

# Starts a committed pipeline run (POST /trigger-apply-redaction-changes).
#
# By the time this is called, the user's changes are already saved: the
# browser committed them with the commit_case_edits() RPC (or started a
# regenerate/retry/initial run), which returned a run id. This only queues
# VMTB-APPLY-REDACTION-CHANGES-V2 for that run, with an asynchronous
# (InvocationType='Event') invoke that returns as soon as Lambda accepts the
# event — an earlier version called Apply over HTTP with a 5s timeout and
# held every Save for the full 5s.
#
# Configure the target with maximum-retry-attempts 0: Apply records its own
# failures on the run (shown to the user with a Retry), and a run that never
# starts is expired to "failed" by get_case_run_state after 2 minutes.
# Re-sending the same run id is harmless — Apply is idempotent.

lambda_client = boto3.client("lambda")

TARGET_FUNCTION_NAME = os.environ["TARGET_FUNCTION_NAME"]

HEADERS = {"Content-Type": "application/json"}

SUPABASE_URL = os.environ.get("SUPABASE_URL", "").rstrip("/")
SUPABASE_SERVICE_ROLE_KEY = os.environ.get("SUPABASE_SERVICE_ROLE_KEY")

import urllib.request

def _case_id_for_run(run_id):
    req = urllib.request.Request(
        f"{SUPABASE_URL}/rest/v1/case_pipeline_runs?id=eq.{run_id}&select=case_id&limit=1",
        headers={
            "apikey": SUPABASE_SERVICE_ROLE_KEY,
            "Authorization": f"Bearer {SUPABASE_SERVICE_ROLE_KEY}",
            "Accept": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        rows = json.loads(resp.read().decode("utf-8"))
    return rows[0]["case_id"] if rows else None


def lambda_handler(event, context):
    try:
        headers = event.get("headers") or {}
        user_id, auth_error = auth_helper.authenticate(headers)
        if auth_error:
            return {"statusCode": auth_error, "headers": HEADERS, "body": json.dumps({"error": "Authentication required."})}

        body = event.get("body")
        body = json.loads(body) if body else {}
        run_id = body.get("run_id")
        if not run_id:
            return {"statusCode": 400, "headers": HEADERS, "body": json.dumps({"error": "run_id is required"})}

        case_id = _case_id_for_run(run_id)
        if not case_id or not auth_helper.check_case_access(user_id, case_id):
            return {"statusCode": 403, "headers": HEADERS, "body": json.dumps({"error": "No access to this case."})}

        lambda_client.invoke(
            FunctionName=TARGET_FUNCTION_NAME,
            InvocationType="Event",
            Payload=json.dumps({"body": json.dumps({"run_id": run_id})}).encode("utf-8"),
        )
        return {"statusCode": 202, "headers": HEADERS, "body": json.dumps({"status": "queued", "run_id": run_id})}

    except Exception as e:
        print(f"Failed to queue run: {e}")
        return {"statusCode": 502, "headers": HEADERS, "body": json.dumps({"error": "Couldn't start processing"})}
