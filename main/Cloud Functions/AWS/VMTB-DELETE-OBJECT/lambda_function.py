import json
import os
import boto3

import s3_keys

s3 = boto3.client("s3")

BUCKET_NAME = os.environ["BUCKET_NAME"]

def lambda_handler(event, context):
    try:
        body = json.loads(event.get("body", "{}"))

        request_id = body.get("request_id")
        files = body.get("delete_files", [])

        if not request_id or not isinstance(files, list) or not files:
            return response(400, "Invalid request body")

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
