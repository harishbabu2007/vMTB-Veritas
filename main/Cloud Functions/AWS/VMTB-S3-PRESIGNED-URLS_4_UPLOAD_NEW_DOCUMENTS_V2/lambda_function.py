import json
import os
import boto3

import auth_helper

s3 = boto3.client("s3")

BUCKET_NAME = os.environ["BUCKET_NAME"]
URL_EXPIRATION_SECONDS = 900  # 15 minutes


def generate_presigned_post(bucket: str, prefix: str):
    return s3.generate_presigned_post(
        Bucket=bucket,
        Key=f"{prefix}${{filename}}",
        Fields={
            "acl": "private"
        },
        Conditions=[
            ["starts-with", "$key", prefix],
            ["content-length-range", 1, 50_000_000]
        ],
        ExpiresIn=URL_EXPIRATION_SECONDS
    )


def lambda_handler(event, context):
    try:
        headers = event.get("headers") or {}
        user_id, error = auth_helper.authenticate(headers)
        if error:
            return {"statusCode": error, "body": json.dumps({"error": "Authentication required."})}

        body = event.get("body")
        body = json.loads(body) if body else {}
        request_id = body.get("request_id")

        if not request_id:
            return {
                "statusCode": 400,
                "body": json.dumps({"error": "request_id is required"})
            }
        if not auth_helper.valid_uuid(request_id):
            return {
                "statusCode": 400,
                "body": json.dumps({"error": "Invalid request_id"})
            }

        case_id = auth_helper.case_id_for_request(request_id)
        if not case_id or not auth_helper.is_case_owner(user_id, case_id):
            return {
                "statusCode": 403,
                "body": json.dumps({"error": "No access to this case."})
            }

        prefix = f"uploads/{request_id}/data/"

        presigned_post = generate_presigned_post(
            BUCKET_NAME,
            prefix
        )

        return {
            "statusCode": 200,
            "headers": {
                "Content-Type": "application/json"
            },
            "body": json.dumps({
                "request_id": request_id,
                "upload": {
                    "bucket": BUCKET_NAME,
                    "prefix": prefix,
                    "url": presigned_post["url"],
                    "fields": presigned_post["fields"]
                }
            })
        }

    except Exception as e:
        return {
            "statusCode": 500,
            "body": json.dumps({"error": str(e)})
        }
