import json
import os
import urllib.parse
import urllib.request

import boto3

import s3_keys
import auth_helper

s3 = boto3.client("s3")

BUCKET_NAME = os.environ["BUCKET_NAME"]
URL_EXPIRATION = 900  # 15 minutes

# Issue #72: the document list comes from the database (case_documents), not
# from re-parsing S3 key names. Reads only — no writes; the service role key
# is used because this Lambda has no user JWT and needs a stable read of
# cases/case_documents regardless of RLS.
SUPABASE_URL = os.environ.get("SUPABASE_URL")
SUPABASE_SERVICE_ROLE_KEY = os.environ.get("SUPABASE_SERVICE_ROLE_KEY")

CORS_HEADERS = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*"
}


def supabase_get(path):
    """GET {SUPABASE_URL}/rest/v1/... and return the rows as a list."""
    if not SUPABASE_URL or not SUPABASE_SERVICE_ROLE_KEY:
        raise RuntimeError(
            "SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are not configured on this Lambda"
        )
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


def live_document_rows(case_id):
    """
    The case's documents as the database sees them NOW: live rows only
    (deleted_at IS NULL). Removals are committed to the database first; the
    S3 file is only renamed once processing gets to it, so the database —
    never the S3 listing — decides which documents exist. A name removed and
    later re-added has a fresh live row and counts as live again.
    """
    query = urllib.parse.urlencode({
        "select": "document_name,file_name",
        "case_id": f"eq.{case_id}",
        "deleted_at": "is.null",
    })
    return supabase_get(f"/rest/v1/case_documents?{query}")


def document_filename(row):
    """
    The filename this document is listed under: its anonymized PDF for
    anything that goes through anonymization, the raw file name for .txt
    documents (never anonymized) and for legacy rows without a
    document_name (their raw upload, if it still exists).
    """
    file_name = row.get("file_name") or ""
    document_name = row.get("document_name")
    if document_name and not file_name.lower().endswith(".txt"):
        return s3_keys.anonymized_filename(document_name)
    return file_name or None


def existing_filenames(request_id):
    """
    Direct children of uploads/{request_id}/data/ that exist right now —
    one listing, used only to confirm a database row's file is actually in
    storage (an anonymized PDF that hasn't been published yet, or a raw
    upload still waiting to be converted, isn't listed). Delimiter='/':
    per-page working folders (data/{doc}/page_0.png) are internal artifacts,
    never documents, and are ignored.
    """
    prefix = s3_keys.data_prefix(request_id)
    names = set()
    paginator = s3.get_paginator("list_objects_v2")
    for page in paginator.paginate(Bucket=BUCKET_NAME, Prefix=prefix, Delimiter="/"):
        for obj in page.get("Contents", []):
            name = obj["Key"][len(prefix):]
            if name and "/" not in name:
                names.add(name)
    return names


def list_document_filenames(request_id):
    """
    Filenames of the user-facing documents for a request, derived from the
    database and confirmed against storage. Sorted, like the S3 listing it
    replaces (S3 returns keys in lexicographic order).
    """
    case_id = case_id_for_request(request_id)
    if case_id is None:
        return []
    existing = existing_filenames(request_id)
    filenames = set()
    for row in live_document_rows(case_id):
        candidate = document_filename(row)
        if candidate and candidate in existing:
            filenames.add(candidate)
    return sorted(filenames)


def presign(request_id, filename):
    return s3.generate_presigned_url(
        "get_object",
        Params={"Bucket": BUCKET_NAME, "Key": s3_keys.original_key(request_id, filename)},
        ExpiresIn=URL_EXPIRATION
    )


def signable_keys(request_id, raw_keys):
    """
    Keys a caller may have signed: only this request's own documents and
    their archived versions (data/ and versions/), never originals/ (unredacted)
    or results/, and nothing that escapes the prefix.
    """
    allowed = (s3_keys.data_prefix(request_id), s3_keys.versions_prefix(request_id))
    keys = []
    for key in raw_keys:
        key = key.strip()
        if key and ".." not in key and key.startswith(allowed):
            keys.append(key)
    return keys


def lambda_handler(event, context):
    try:
        headers = event.get("headers") or {}
        user_id, error = auth_helper.authenticate(headers)
        if error:
            return {"statusCode": error, "headers": CORS_HEADERS, "body": json.dumps({"error": "Authentication required."})}

        params = event.get("queryStringParameters") or {}
        request_id = params.get("request_id")
        
        # We need the case_id to check access. 
        # request_id in these params corresponds to the request_id in the cases table.
        # But we need case_id.
        case_id = case_id_for_request(request_id)
        if not case_id or not auth_helper.check_case_access(user_id, case_id):
            return {"statusCode": 403, "headers": CORS_HEADERS, "body": json.dumps({"error": "No access to this case."})}

        # Optional: re-sign just one document. The frontend calls this right
        # before opening a document, so a list fetched long ago (URLs expire
        # after URL_EXPIRATION) can never hand the viewer an expired URL.
        only_filename = params.get("filename")
        # Optional: sign specific document versions (comma-separated keys).
        # MTB members viewing the last verified version of a case read the
        # document versions as they were when the owner verified it.
        version_keys = params.get("version_keys")

        if not request_id:
            return {
                "statusCode": 400,
                "headers": CORS_HEADERS,
                "body": json.dumps({"error": "request_id is required"})
            }

        if version_keys is not None:
            keys = signable_keys(request_id, version_keys.split(","))
            files = [{
                "key": key,
                "url": s3.generate_presigned_url(
                    "get_object", Params={"Bucket": BUCKET_NAME, "Key": key}, ExpiresIn=URL_EXPIRATION),
            } for key in keys]
            return {
                "statusCode": 200,
                "headers": CORS_HEADERS,
                "body": json.dumps({"files": files, "expires_in": URL_EXPIRATION})
            }

        filenames = list_document_filenames(request_id)
        if only_filename is not None:
            if only_filename not in filenames:
                return {
                    "statusCode": 404,
                    "headers": CORS_HEADERS,
                    "body": json.dumps({"error": "file not found"})
                }
            filenames = [only_filename]

        files = [{"filename": f, "url": presign(request_id, f)} for f in filenames]

        return {
            "statusCode": 200,
            "headers": CORS_HEADERS,
            "body": json.dumps({"files": files, "expires_in": URL_EXPIRATION})
        }

    except Exception as e:
        return {
            "statusCode": 500,
            "headers": CORS_HEADERS,
            "body": json.dumps({"error": str(e)})
        }
