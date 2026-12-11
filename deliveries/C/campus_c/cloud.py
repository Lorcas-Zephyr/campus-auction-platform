import json
import urllib.error
import urllib.request
from urllib.parse import urlsplit
from .errors import BusinessError, require
from .rules import evaluate_bid


class LocalJudge:
    source = "LOCAL_TEST"

    def judge(self, payload):
        return evaluate_bid(payload)


class FunctionGraphJudge:
    source = "FUNCTIONGRAPH"

    def __init__(self, endpoint, secret, timeout=5):
        parsed = urlsplit(endpoint)
        require(parsed.scheme == "https" and parsed.hostname and not parsed.username and not parsed.fragment, "CLOUD_CONFIG", "云判定地址必须为 HTTPS")
        require(bool(secret), "CLOUD_CONFIG", "缺少云函数调用密钥")
        self.endpoint, self.secret, self.timeout = endpoint, secret, timeout

    def judge(self, payload):
        request = urllib.request.Request(self.endpoint, json.dumps(payload).encode(), {
            "Content-Type": "application/json", "X-Service-Key": self.secret,
        }, method="POST")
        # 禁止跳转，避免服务密钥随重定向转发至另一地址。
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                return None
        try:
            with urllib.request.build_opener(NoRedirect).open(request, timeout=self.timeout) as response:
                raw = response.read(65537)
            require(len(raw) <= 65536, "CLOUD_RESPONSE", "云函数响应过大", 502)
            data = json.loads(raw)
            # 兼容 API Gateway 透传与 FunctionGraph HTTP 包装响应。
            if isinstance(data, dict) and "statusCode" in data:
                require(data["statusCode"] == 200, "CLOUD_RESPONSE", "云函数返回异常状态", 502)
                data = json.loads(data["body"]) if isinstance(data.get("body"), str) else data.get("body")
            require(isinstance(data, dict), "CLOUD_RESPONSE", "云函数响应格式错误", 502)
            return data
        except BusinessError:
            raise
        except (urllib.error.URLError, TimeoutError, OSError, ValueError, TypeError):
            raise BusinessError("CLOUD_UNAVAILABLE", "云判定暂不可用，未扣款，请重试", 503) from None
