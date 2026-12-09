import json
import os
import boto3

import s3_keys
import auth_helper

s3 = boto3.client("s3")

BUCKET_NAME = os.environ["BUCKET_NAME"]

# Needed for case_id_for_request
SUPABASE_URL = os.environ.get("SUPABASE_URL")
SUPABASE_SERVICE_ROLE_KEY = os.environ.get("SUPABASE_SERVICE_ROLE_KEY")

import urllib.parse
import urllib.request

def supabase_get(path):
    req = urllib.request.Request(
        f"{SUPABASE_URL.rstrip('/')}{path}",
        headers={
            "apikey": SUPABASE_SERVICE_ROLE_KEY,
            "Authorization": f"Bearer {SUPABASE_SERVICE_ROLE_KEY}",
            "Accept": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        return json.loads(resp.read().decode("utf-8"))

def case_id_for_request(request_id):
    query = urllib.parse.urlencode({"select": "id", "request_id": f"eq.{request_id}"})
    rows = supabase_get(f"/rest/v1/cases?{query}")
    return rows[0]["id"] if rows else None

def lambda_handler(event, context):
    try:
        headers = event.get("headers") or {}
        user_id, error = auth_helper.authenticate(headers)
        if error:
            return response(error, {"error": "Authentication required."})

        body = json.loads(event.get("body", "{}"))

        request_id = body.get("request_id")
        files = body.get("delete_files", [])

        if not request_id or not isinstance(files, list) or not files:
            return response(400, {"error": "Invalid request body"})
            
        case_id = case_id_for_request(request_id)
        if not case_id or not auth_helper.check_case_access(user_id, case_id):
            return response(403, {"error": "No access to this case."})

        renamed = []

        for filename in files:
            old_key = s3_keys.original_key(request_id, filename)
            new_key = s3_keys.deleted_key(request_id, filename)

            # Copy object
            s3.copy_object(
                Bucket=BUCKET_NAME,
                CopySource={"Bucket": BUCKET_NAME, "Key": old_key},
                Key=new_key
            )

            # Delete original
            s3.delete_object(
                Bucket=BUCKET_NAME,
                Key=old_key
            )

            renamed.append({
                "from": filename,
                "to": f"{s3_keys.DELETE_PREFIX}{filename}"
            })

        return response(200, {
            "message": "Files renamed successfully",
            "renamed": renamed
        })

    except Exception as e:
        return response(500, str(e))


def response(status_code, body):
    return {
        "statusCode": status_code,
        "headers": {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type"
        },
        "body": json.dumps(body)
    }
