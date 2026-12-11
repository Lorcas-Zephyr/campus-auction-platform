"""FunctionGraph Python 入口：bid_handler.handler；同层包含 rules.py。"""
import base64
import hmac
import json
import os
from rules import evaluate_bid


def handler(event, context):
    if isinstance(event, str):
        try:
            event = json.loads(event)
        except ValueError:
            event = {}
    if not isinstance(event, dict):
        event = {}
    raw_headers = event.get("headers")
    headers = {str(k).lower(): v for k, v in raw_headers.items()} if isinstance(raw_headers, dict) else {}
    getter = getattr(context, 'getUserData', None)
    secret = (getter('C_FUNCTION_SECRET') if callable(getter) else None) or os.environ.get('C_FUNCTION_SECRET', '')
    if len(secret) < 24 or not hmac.compare_digest(str(headers.get("x-service-key", "")), secret):
        return {"statusCode": 403, "body": json.dumps({"code": "FORBIDDEN"})}
    try:
        body = event.get("body", "{}")
        if event.get("isBase64Encoded"):
            body = base64.b64decode(body).decode("utf-8")
        payload = json.loads(body) if isinstance(body, str) else body
        result = evaluate_bid(payload)
    except (ValueError, TypeError, UnicodeError):
        result = {"accepted": False, "code": "INVALID_RULE_INPUT"}
    return {"statusCode": 200, "headers": {"Content-Type": "application/json"}, "body": json.dumps(result)}
