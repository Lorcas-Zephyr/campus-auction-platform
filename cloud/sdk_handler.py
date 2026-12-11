"""IAM-only FunctionGraph entry: sdk_handler.handler. Do not add an anonymous HTTP trigger."""
import json
from rules import evaluate_bid


def handler(event, context):
    try:
        payload = json.loads(event) if isinstance(event, str) else event
        return evaluate_bid(payload)
    except (ValueError, TypeError, UnicodeError):
        return {"accepted": False, "code": "INVALID_RULE_INPUT"}
