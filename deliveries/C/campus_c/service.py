import hashlib
import json
import uuid
from datetime import timedelta
from .errors import BusinessError, require
from .ledger import Ledger
from .rules import iso, parse_time


class AuctionService:
    def __init__(self, db, clock, judge, ledger=None):
        self.db, self.clock, self.judge = db, clock, judge
        self.ledger = ledger or Ledger()

    def user(self, actor):
        with self.db.connect() as c:
            user = c.execute("SELECT * FROM users WHERE id=?", (actor,)).fetchone()
        require(user is not None, "UNAUTHORIZED", "请先登录", 401)
        return dict(user)

    def admin(self, actor):
        require(self.user(actor)["role"] == "admin", "FORBIDDEN", "需要管理员权限", 403)

    @staticmethod
    def _cached(c, actor, key, fingerprint):
        row = c.execute("SELECT * FROM idempotency WHERE actor_id=? AND request_key=?", (actor, key)).fetchone()
        if row:
            require(row["fingerprint"] == fingerprint, "IDEMPOTENCY_CONFLICT", "同一幂等键不能用于不同出价", 409)
            return json.loads(row["response_json"])

    @staticmethod
    def _validate_decision(decision, payload):
        require(isinstance(decision, dict) and type(decision.get("accepted")) is bool,
                "CLOUD_RESPONSE", "云函数未返回有效判断", 502)
        require(decision.get("code") in {"OK", "ROLE_FORBIDDEN", "SELF_BID", "AUCTION_INACTIVE", "AUCTION_ENDED", "BID_TOO_LOW"},
                "CLOUD_RESPONSE", "云函数返回未知结果", 502)
        require(decision.get("version") == payload["auction"]["version"] and type(decision.get("version")) is int,
                "CLOUD_RESPONSE", "云函数未回传对应版本", 502)
        require((decision["code"] == "OK") == decision["accepted"], "CLOUD_RESPONSE", "云函数结果不一致", 502)
        require(type(decision.get("extended")) is bool and type(decision.get("minimum_cents")) is int,
                "CLOUD_RESPONSE", "云函数字段缺失", 502)
        try:
            end = parse_time(decision["ends_at"])
            original = parse_time(payload["auction"]["ends_at"])
            now = parse_time(payload["now"])
        except (KeyError, TypeError, ValueError):
            raise BusinessError("CLOUD_RESPONSE", "云函数截止时间无效", 502) from None
        auction = payload["auction"]
        minimum = auction["current_cents"] + auction["increment_cents"]
        extended = (decision["accepted"] and end > now and original - now <= timedelta(minutes=5))
        expected_end = max(original, now + timedelta(minutes=5)) if extended else original
        require(decision["minimum_cents"] == minimum,
                "CLOUD_RESPONSE", "云函数最低价与竞拍快照不一致", 502)
        require(decision["extended"] == extended and end == expected_end,
                "CLOUD_RESPONSE", "云函数延时结果与规则不一致", 502)

    def bid(self, actor, auction_id, amount, key):
        user = self.user(actor)
        require(user["role"] == "student", "FORBIDDEN", "管理员不得参与买卖", 403)
        require(type(amount) is int and 0 < amount <= 10**12, "INVALID_AMOUNT", "金额须为正整数，单位为分")
        require(isinstance(key, str) and 1 <= len(key) <= 128, "INVALID_KEY", "需提供 1 至 128 字符的幂等键")
        fingerprint = hashlib.sha256(json.dumps([auction_id, amount]).encode()).hexdigest()
        for _ in range(2):
            with self.db.connect() as c:
                cached = self._cached(c, actor, key, fingerprint)
                if cached:
                    return cached
                auction = c.execute("SELECT * FROM auctions WHERE id=?", (auction_id,)).fetchone()
            require(auction is not None, "NOT_FOUND", "竞拍不存在", 404)
            now = self.clock.now()
            payload = {"auction": dict(auction), "bidder_id": actor, "bidder_role": user["role"],
                       "amount_cents": amount, "now": iso(now)}
            decision = self.judge.judge(payload)
            self._validate_decision(decision, payload)
            response = {"committed": False, "cloud": decision, "source": self.judge.source}
            if not decision["accepted"]:
                return response
            # 网络调用已结束；事务中重读快照，防止旧云判定覆盖新出价。
            with self.db.transaction() as c:
                cached = self._cached(c, actor, key, fingerprint)
                if cached:
                    return cached
                fresh = c.execute("SELECT * FROM auctions WHERE id=?", (auction_id,)).fetchone()
                if fresh["version"] != auction["version"] or fresh["status"] != "ACTIVE":
                    continue
                commit_time = self.clock.now()
                if commit_time >= parse_time(fresh["ends_at"]):
                    raise BusinessError("AUCTION_ENDED", "竞拍已结束，未扣款", 409)
                # 在截止前 5 分钟这一边界跨越后，重新请求云端，避免漏延时。
                if (parse_time(fresh["ends_at"]) - commit_time <= timedelta(minutes=5)) != (parse_time(fresh["ends_at"]) - now <= timedelta(minutes=5)):
                    continue
                hold = c.execute("SELECT * FROM holds WHERE auction_id=?", (auction_id,)).fetchone()
                event = "bid:" + uuid.uuid4().hex
                if hold:
                    self.ledger.release(c, hold["user_id"], hold["amount_cents"], event + ":release", iso(commit_time))
                    c.execute("DELETE FROM holds WHERE auction_id=?", (auction_id,))
                # 同一人加价时先退旧冻结，再冻结新总额；失败会一并回滚。
                self.ledger.reserve(c, actor, amount, event + ":reserve", iso(commit_time))
                c.execute("INSERT INTO holds VALUES(?,?,?)", (auction_id, actor, amount))
                c.execute("UPDATE auctions SET current_cents=?,ends_at=?,leader_id=?,version=version+1 WHERE id=?",
                          (amount, decision["ends_at"], actor, auction_id))
                cursor = c.execute("INSERT INTO bids(auction_id,bidder_id,amount_cents,created_at,request_key,cloud_json) VALUES(?,?,?,?,?,?)",
                                   (auction_id, actor, amount, iso(commit_time), key, json.dumps(decision)))
                response.update(committed=True, bid_id=cursor.lastrowid, version=fresh["version"] + 1)
                c.execute("INSERT INTO idempotency VALUES(?,?,?,?)", (actor, key, fingerprint, json.dumps(response)))
                return response
        raise BusinessError("VERSION_CONFLICT", "竞价已变化，请刷新后重试", 409)

    def close_due_auctions(self):
        now = self.clock.now()
        with self.db.connect() as c:
            ids = [r[0] for r in c.execute("SELECT id FROM auctions WHERE status='ACTIVE' AND ends_at<=?", (iso(now),))]
        done, errors = [], []
        for auction_id in ids:
            try:
                with self.db.transaction() as c:
                    a = c.execute("SELECT * FROM auctions WHERE id=?", (auction_id,)).fetchone()
                    if a["status"] != "ACTIVE" or parse_time(a["ends_at"]) > now:
                        continue
                    hold = c.execute("SELECT * FROM holds WHERE auction_id=?", (auction_id,)).fetchone()
                    if a["leader_id"] is None:
                        require(hold is None, "HOLD_MISMATCH", "无人出价的竞拍存在冻结记录", 500)
                        c.execute("UPDATE auctions SET status='UNSOLD',version=version+1 WHERE id=?", (auction_id,))
                    else:
                        require(hold and hold["user_id"] == a["leader_id"] and hold["amount_cents"] == a["current_cents"],
                                "HOLD_MISMATCH", "最高价与冻结记录不一致", 500)
                        order = "auction-" + auction_id
                        c.execute("INSERT INTO orders(id,kind,buyer_id,seller_id,amount_cents,created_at,status,source_auction) VALUES(?,'AUCTION',?,?,?,?, 'AWAITING_SHIPMENT',?)",
                                  (order, a["leader_id"], a["seller_id"], a["current_cents"], iso(now), auction_id))
                        self.ledger.settle(c, a["leader_id"], a["current_cents"], order, f"settle:{auction_id}", iso(now))
                        c.execute("DELETE FROM holds WHERE auction_id=?", (auction_id,))
                        c.execute("UPDATE auctions SET status='SOLD',version=version+1 WHERE id=?", (auction_id,))
                    done.append(auction_id)
            except BusinessError as error:
                errors.append({"auction_id": auction_id, "code": error.code})
        return {"closed": done, "errors": errors}

    def expire_orders(self):
        now = self.clock.now()
        with self.db.connect() as c:
            ids = [r[0] for r in c.execute("SELECT id FROM orders WHERE kind='FIXED' AND status='PENDING_PAYMENT' AND created_at<=?", (iso(now - timedelta(minutes=30)),))]
        done, errors = [], []
        for order_id in ids:
            try:
                with self.db.transaction() as c:
                    order = c.execute("SELECT * FROM orders WHERE id=?", (order_id,)).fetchone()
                    if order["status"] != "PENDING_PAYMENT":
                        continue
                    self.ledger.refund(c, order, iso(now))
                    c.execute("UPDATE orders SET status='EXPIRED' WHERE id=?", (order_id,))
                    c.execute("UPDATE products SET locked=0 WHERE id=?", (order["product_id"],))
                    done.append(order_id)
            except BusinessError as error:
                errors.append({"order_id": order_id, "code": error.code})
        return {"expired": done, "errors": errors}

    def run_maintenance(self):
        return {"now": iso(self.clock.now()), "fixed_orders": self.expire_orders(), "auctions": self.close_due_auctions()}
