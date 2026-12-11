"""定时触发器和控制台手动测试均调用此入口，不接受事件指定回调地址。"""
import json
import os
import urllib.request
from urllib.parse import urlsplit


def handler(event, context):
    endpoint = os.environ.get("C_MAINTENANCE_URL", "")
    secret = os.environ.get("C_TASK_SECRET", "")
    if urlsplit(endpoint).scheme != "https" or not secret:
        raise RuntimeError("定时任务缺少 HTTPS 回调地址或任务密钥")
    request = urllib.request.Request(endpoint, b"{}", {
        "Content-Type": "application/json", "X-Task-Key": secret,
    }, method="POST")
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None
    with urllib.request.build_opener(NoRedirect).open(request, timeout=20) as response:
        raw = response.read(1024 * 1024)
    result = json.loads(raw)
    if result.get("fixed_orders", {}).get("errors") or result.get("auctions", {}).get("errors"):
        raise RuntimeError("部分任务处理失败，请查后端任务日志")
    return result
