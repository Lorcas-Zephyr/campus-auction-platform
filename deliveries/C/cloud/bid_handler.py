"""FunctionGraph Python 入口：bid_handler.handler；部署包含 campus_c/rules.py。"""
import base64
import hmac
import json
import os
from campus_c.rules import evaluate_bid


def handler(event, context):
    if isinstance(event, str):
        event = json.loads(event)
    headers = {k.lower(): v for k, v in event.get("headers", {}).items()}
    secret = os.environ.get("C_FUNCTION_SECRET", "")
    if not secret or not hmac.compare_digest(str(headers.get("x-service-key", "")), secret):
        return {"statusCode": 403, "body": json.dumps({"code": "FORBIDDEN"})}
    try:
        body = event.get("body", "{}")
        if event.get("isBase64Encoded"):
            body = base64.b64decode(body).decode("utf-8")
        payload = json.loads(body) if isinstance(body, str) else body
        result = evaluate_bid(payload)
    except (ValueError, TypeError):
        result = {"accepted": False, "code": "INVALID_RULE_INPUT"}
    return {"statusCode": 200, "headers": {"Content-Type": "application/json"}, "body": json.dumps(result)}
