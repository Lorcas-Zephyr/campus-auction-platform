import argparse
import hmac
import json
import logging
import os
from pathlib import Path
import re
import secrets
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit
from .assets import AssetService, ObsStore
from .clock import Clock
from .cloud import FunctionGraphJudge, LocalJudge
from .db import Database
from .errors import BusinessError, require
from .moderation import ModerationService
from .rules import iso
from .seed import seed
from .service import AuctionService


ROOT = Path(__file__).resolve().parent.parent


def build_handler(db, service, moderation, assets, tokens, task_secret):
    class Handler(BaseHTTPRequestHandler):
        server_version = "CampusC/1.0"

        def log_message(self, fmt, *args):
            # 不记录查询串、Authorization、请求体和 OBS 签名链接。
            logging.info("HTTP %s", self.command)

        def reply(self, data, status=200, content_type="application/json; charset=utf-8"):
            raw = data if isinstance(data, bytes) else json.dumps(data, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https:; connect-src 'self' https:; object-src 'none'; frame-ancestors 'none'")
            if content_type.startswith("text/csv"):
                self.send_header("Content-Disposition", 'attachment; filename="moderation-records.csv"')
            self.end_headers()
            self.wfile.write(raw)

        def actor(self):
            auth = self.headers.get("Authorization", "")
            supplied = auth[7:] if auth.startswith("Bearer ") else ""
            actor = next((user for token, user in tokens.items() if hmac.compare_digest(token, supplied)), None)
            require(actor is not None, "UNAUTHORIZED", "请填写当前账号的访问令牌", 401)
            return actor

        def body(self):
            length = int(self.headers.get("Content-Length", "0"))
            require(0 <= length <= 131072, "BODY_TOO_LARGE", "请求体过大", 413)
            data = json.loads(self.rfile.read(length) or b"{}")
            require(isinstance(data, dict), "INVALID_BODY", "请求体须为 JSON 对象")
            return data

        def do_GET(self):
            self.handle_request()

        def do_POST(self):
            self.handle_request()

        def handle_request(self):
            request_id = secrets.token_hex(8)
            try:
                parsed = urlsplit(self.path)
                path, method = parsed.path, self.command
                if method == "GET" and path in {"/", "/app.js", "/style.css"}:
                    filename = {"/": "index.html", "/app.js": "app.js", "/style.css": "style.css"}[path]
                    types = {"index.html": "text/html; charset=utf-8", "app.js": "text/javascript; charset=utf-8", "style.css": "text/css; charset=utf-8"}
                    return self.reply((ROOT / "web" / filename).read_bytes(), content_type=types[filename])
                if path == "/health" and method == "GET":
                    return self.reply({"status": "ok", "judge": service.judge.source, "obs_configured": assets.store is not None})
                if path == "/api/internal/maintenance" and method == "POST":
                    require(bool(task_secret) and hmac.compare_digest(self.headers.get("X-Task-Key", ""), task_secret), "FORBIDDEN", "任务凭证无效", 403)
                    return self.reply(service.run_maintenance())
                actor = self.actor()
                if method == "GET" and path == "/api/state":
                    user = service.user(actor)
                    with db.connect() as c:
                        auctions = [dict(r) for r in c.execute("SELECT * FROM auctions ORDER BY id")]
                        orders = [dict(r) for r in c.execute("SELECT * FROM orders" + (" WHERE buyer_id=? OR seller_id=?" if user["role"] != "admin" else ""), (actor, actor) if user["role"] != "admin" else ())]
                        wallets = [dict(r) for r in c.execute("SELECT * FROM users" + (" WHERE id=?" if user["role"] != "admin" else ""), (actor,) if user["role"] != "admin" else ())]
                        files = [dict(r) for r in c.execute("SELECT id,owner_id,purpose,status,content_type FROM assets" + (" WHERE owner_id=?" if user["role"] != "admin" else ""), (actor,) if user["role"] != "admin" else ())]
                    return self.reply({"user": user, "now": iso(service.clock.now()), "judge": service.judge.source,
                                       "simulation": service.clock.simulation, "auctions": auctions, "orders": orders,
                                       "wallets": wallets, "assets": files, "obs_configured": assets.store is not None})
                filters = {k: v[0] for k, v in parse_qs(parsed.query).items() if k in {"user_id", "word", "start", "end"}}
                if method == "GET" and path == "/api/moderation/records":
                    return self.reply(moderation.records(actor, **filters))
                if method == "GET" and path == "/api/moderation/export":
                    return self.reply(moderation.export_csv(actor, **filters), content_type="text/csv; charset=utf-8")
                if method == "GET" and path == "/api/ledger":
                    user = service.user(actor)
                    with db.connect() as c:
                        rows = c.execute("SELECT * FROM ledger" + (" WHERE account IN (?,?)" if user["role"] != "admin" else "") + " ORDER BY id", (f"user:{actor}:available", f"user:{actor}:frozen") if user["role"] != "admin" else ()).fetchall()
                    return self.reply([dict(r) for r in rows])
                require(method == "POST", "NOT_FOUND", "接口不存在", 404)
                body = self.body()
                match = re.fullmatch(r"/api/auctions/([A-Za-z0-9_-]{1,128})/bids", path)
                if match:
                    return self.reply(service.bid(actor, match[1], body.get("amount_cents"), self.headers.get("Idempotency-Key")))
                if path == "/api/clock":
                    service.admin(actor)
                    return self.reply({"now": service.clock.set(body.get("now"))})
                if path == "/api/maintenance":
                    service.admin(actor)
                    return self.reply(service.run_maintenance())
                if path == "/api/moderation/submit":
                    return self.reply(moderation.submit(actor, body.get("product_id"), body.get("revision"), body.get("title"), body.get("description", "")))
                if path == "/api/assets/upload-link":
                    return self.reply(assets.upload_link(actor, body.get("purpose"), body.get("content_type"), body.get("ttl", 120)))
                match = re.fullmatch(r"/api/assets/([a-f0-9]{32})/(confirm|download-link)", path)
                if match:
                    return self.reply(assets.confirm(actor, match[1]) if match[2] == "confirm" else assets.download_link(actor, match[1], body.get("ttl", 60)))
                raise BusinessError("NOT_FOUND", "接口不存在", 404)
            except BusinessError as error:
                self.reply({"code": error.code, "message": error.message, "request_id": request_id}, error.status)
            except (ValueError, TypeError, UnicodeDecodeError):
                self.reply({"code": "INVALID_INPUT", "message": "字段格式无效，请检查时间、金额和 JSON", "request_id": request_id}, 400)
            except Exception:
                logging.exception("请求失败 request_id=%s", request_id)
                self.reply({"code": "INTERNAL_ERROR", "message": "处理失败，事务已回滚", "request_id": request_id}, 500)
    return Handler


def main():
    parser = argparse.ArgumentParser(description="成员 C 的独立联调服务")
    parser.add_argument("--demo", action="store_true", help="初始化本地演示数据和模拟时钟")
    parser.add_argument("--judge", choices=["local", "cloud"], default="cloud")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--db", default=str(ROOT / "data" / "campus.db"))
    args = parser.parse_args()
    require(args.demo or args.judge == "cloud", "CONFIG", "非演示环境必须使用云端规则")
    Path(args.db).parent.mkdir(parents=True, exist_ok=True)
    db = Database(args.db)
    clock = Clock(db, simulation=args.demo)
    if args.demo:
        seed(db, clock)
    judge = LocalJudge() if args.judge == "local" else FunctionGraphJudge(os.environ.get("C_FUNCTION_URL", ""), os.environ.get("C_FUNCTION_SECRET", ""))
    credentials_path = Path(args.db).parent / "demo-tokens.json"
    if args.demo:
        if credentials_path.exists():
            credentials = json.loads(credentials_path.read_text(encoding="utf-8"))
        else:
            credentials = {user: secrets.token_urlsafe(32) for user in ("student1", "student2", "student3", "admin")}
            credentials["task_secret"] = secrets.token_urlsafe(32)
            credentials_path.write_text(json.dumps(credentials, indent=2), encoding="utf-8")
        tokens = {token: user for user, token in credentials.items() if user != "task_secret"}
        task_secret = os.environ.get("C_TASK_SECRET", credentials["task_secret"])
    else:
        tokens = json.loads(os.environ.get("C_API_TOKENS", "{}"))
        task_secret = os.environ.get("C_TASK_SECRET", "")
        require(bool(tokens) and bool(task_secret), "CONFIG", "需要 A 提供用户映射，并配置 API 与任务凭证")
    service = AuctionService(db, clock, judge)
    words = json.loads(os.environ.get("C_BANNED_WORDS", '["代开发票","考试答案"]'))
    moderation = ModerationService(db, clock, service, words)
    store = None
    if os.environ.get("OBS_BUCKET"):
        store = ObsStore(os.environ["OBS_BUCKET"], os.environ.get("OBS_ENDPOINT", ""), os.environ.get("OBS_ACCESS_KEY", ""), os.environ.get("OBS_SECRET_KEY", ""), os.environ.get("OBS_SECURITY_TOKEN"))
    assets = AssetService(db, service, store)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    print(f"打开 http://{args.host}:{args.port}  判定来源：{judge.source}", flush=True)
    if args.demo:
        print(f"演示账号令牌保存在 {credentials_path}，请勿提交此文件。", flush=True)
    ThreadingHTTPServer((args.host, args.port), build_handler(db, service, moderation, assets, tokens, task_secret)).serve_forever()


if __name__ == "__main__":
    main()
