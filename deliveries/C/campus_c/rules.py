"""纯规则函数；本地测试与 FunctionGraph 使用同一份代码。金额单位：分。"""
from datetime import datetime, timedelta, timezone


def parse_time(value):
    if not isinstance(value, str):
        raise ValueError("时间必须是含时区的 ISO 8601 字符串")
    result = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if result.tzinfo is None:
        raise ValueError("时间缺少时区")
    return result.astimezone(timezone.utc)


def iso(value):
    return value.astimezone(timezone.utc).isoformat(timespec="microseconds")


def evaluate_bid(payload):
    """仅判定，不修改竞拍或余额。now、身份及价格快照由后端提供。"""
    try:
        auction = payload["auction"]
        amount = payload["amount_cents"]
        version = auction["version"]
        current, increment = auction["current_cents"], auction["increment_cents"]
        for number in (amount, current, increment, version):
            if type(number) is not int or number < 0 or number > 10**12:
                raise ValueError("金额或版本无效")
        if increment == 0:
            raise ValueError("加价幅度须大于零")
        now, end = parse_time(payload["now"]), parse_time(auction["ends_at"])
        minimum = current + increment
        code = "OK"
        if payload["bidder_role"] != "student":
            code = "ROLE_FORBIDDEN"
        elif payload["bidder_id"] == auction["seller_id"]:
            code = "SELF_BID"
        elif auction["status"] != "ACTIVE":
            code = "AUCTION_INACTIVE"
        elif now >= end:
            code = "AUCTION_ENDED"
        elif amount < minimum:
            code = "BID_TOO_LOW"
        accepted = code == "OK"
        extended = accepted and end - now <= timedelta(minutes=5)
        return {
            "accepted": accepted, "code": code, "version": version,
            "minimum_cents": minimum, "extended": extended,
            "ends_at": iso(max(end, now + timedelta(minutes=5)) if extended else end),
        }
    except (KeyError, TypeError, ValueError, OverflowError):
        return {"accepted": False, "code": "INVALID_RULE_INPUT"}
