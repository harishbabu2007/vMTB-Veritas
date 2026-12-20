import json
import os
from typing import Any, Optional

import boto3

import s3_keys
import auth_helper

s3 = boto3.client("s3")

BUCKET_NAME = os.environ["BUCKET_NAME"]
URL_EXPIRATION = 900  # 15 minutes — same convention as VMTB-GET-REPORTS

# Only ever serves uploads/{request_id}/originals/ — the retained unredacted
# page images the manual redaction editor renders against. This prefix is
# never referenced by VMTB-GET-REPORTS (which only lists .../data/) and
# these URLs must never be surfaced anywhere outside the editor UI, since
# unlike the anonymized files this route exists specifically to serve, these
# pages contain real, unredacted PII. Callers should only invoke this when
# a user has explicitly opened the redaction editor for one specific
# document, never for the general report-viewing path.


def lambda_handler(event, context):
    try:
        headers = event.get("headers") or {}
        user_id, error = auth_helper.authenticate(headers)
        if error:
            return response(error, {"error": "Authentication required."})

        params = event.get("queryStringParameters") or {}
        request_id = params.get("request_id")
        document_name = params.get("document_name")
        if not request_id or not document_name:
            return response(400, {"error": "request_id and document_name are required"})
        if not auth_helper.valid_uuid(request_id):
            return response(400, {"error": "Invalid request_id"})

        case_id = auth_helper.case_id_for_request(request_id)
        if not case_id or not auth_helper.is_case_owner(user_id, case_id):
            return response(403, {"error": "No access to this case."})

        item_name = s3_keys.item_name(document_name)
        prefix = s3_keys.originals_item_prefix(request_id, item_name)

        listing = s3.list_objects_v2(Bucket=BUCKET_NAME, Prefix=prefix)

        pages = []
        for obj in listing.get("Contents", []):
            key = obj["Key"]
            if key.endswith("/") or not key.lower().endswith(".png"):
                continue
            filename = key.split("/")[-1]
            url = s3.generate_presigned_url(
                "get_object",
                Params={"Bucket": BUCKET_NAME, "Key": key},
                ExpiresIn=URL_EXPIRATION,
            )
            pages.append({"page_number": s3_keys.extract_page_number(filename), "url": url})

        pages.sort(key=lambda p: p["page_number"])

        return response(200, {"pages": pages, "available": len(pages) > 0})

    except Exception as e:
        return response(500, {"error": str(e)})


def response(status_code, body):
    return {
        "statusCode": status_code,
        "headers": {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*",
        },
        "body": json.dumps(body),
    }
