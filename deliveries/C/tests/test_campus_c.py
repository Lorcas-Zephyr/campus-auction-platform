import csv
import io
import json
import os
import tempfile
import unittest
from datetime import datetime, timezone

from campus_c.assets import AssetService
from campus_c.clock import Clock
from campus_c.cloud import LocalJudge
from campus_c.db import Database
from campus_c.errors import BusinessError
from campus_c.moderation import ModerationService
from campus_c.rules import evaluate_bid
from campus_c.seed import seed
from campus_c.service import AuctionService


def instant(value):
    return datetime.fromisoformat(value).astimezone(timezone.utc)


class CampusCTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.db = Database(os.path.join(self.temp.name, "test.db"))
        self.clock = Clock(self.db, simulation=True)
        seed(self.db, self.clock)
        self.service = AuctionService(self.db, self.clock, LocalJudge())

    def tearDown(self):
        self.temp.cleanup()

    def test_bid_floor_idempotency_and_frozen_balance(self):
        rejected = self.service.bid("student2", "auction1", 10500, "bid-105")
        self.assertFalse(rejected["cloud"]["accepted"])
        self.assertEqual(rejected["cloud"]["code"], "BID_TOO_LOW")
        with self.db.connect() as c:
            self.assertEqual(c.execute("SELECT COUNT(*) FROM bids").fetchone()[0], 0)
            self.assertEqual(tuple(c.execute("SELECT available,frozen FROM users WHERE id='student2'").fetchone()), (95000, 0))

        accepted = self.service.bid("student2", "auction1", 11000, "bid-110")
        repeated = self.service.bid("student2", "auction1", 11000, "bid-110")
        self.assertTrue(accepted["committed"])
        self.assertEqual(accepted, repeated)
        with self.db.connect() as c:
            self.assertEqual(tuple(c.execute("SELECT available,frozen FROM users WHERE id='student2'").fetchone()), (84000, 11000))
            self.assertEqual(c.execute("SELECT COUNT(*) FROM bids").fetchone()[0], 1)
            self.assertEqual(c.execute("SELECT COUNT(*) FROM ledger WHERE event_id LIKE 'bid:%'").fetchone()[0], 2)

    def test_last_five_minutes_extend_and_ten_minute_boundary_does_not(self):
        self.clock.set("2026-11-27T11:56:00+08:00")
        result = self.service.bid("student2", "auction1", 11000, "late-bid")
        self.assertTrue(result["cloud"]["extended"])
        self.assertEqual(result["cloud"]["ends_at"], "2026-11-27T04:01:00.000000+00:00")

        self.clock.set("2026-11-27T11:50:00+08:00")
        result = self.service.bid("student3", "auction2", 11000, "early-bid")
        self.assertFalse(result["cloud"]["extended"])
        self.assertEqual(result["cloud"]["ends_at"], "2026-11-27T04:00:00.000000+00:00")

    def test_self_bid_and_reused_key_with_different_amount_are_rejected(self):
        result = self.service.bid("student1", "auction1", 11000, "seller-bid")
        self.assertEqual(result["cloud"]["code"], "SELF_BID")
        self.service.bid("student2", "auction1", 11000, "same-key")
        with self.assertRaises(BusinessError) as caught:
            self.service.bid("student2", "auction1", 12000, "same-key")
        self.assertEqual(caught.exception.code, "IDEMPOTENCY_CONFLICT")

    def test_maintenance_settles_auction_and_refunds_expired_fixed_order_once(self):
        self.service.bid("student2", "auction1", 11000, "winner")
        self.clock.set("2026-11-27T12:02:00+08:00")
        first = self.service.run_maintenance()
        second = self.service.run_maintenance()
        self.assertEqual(first["fixed_orders"]["expired"], ["fixed1"])
        self.assertEqual(first["auctions"]["closed"], ["auction1", "auction2"])
        self.assertEqual(second["fixed_orders"]["expired"], [])
        self.assertEqual(second["auctions"]["closed"], [])
        with self.db.connect() as c:
            self.assertEqual(c.execute("SELECT status FROM orders WHERE id='fixed1'").fetchone()[0], "EXPIRED")
            self.assertEqual(c.execute("SELECT amount_cents FROM escrow WHERE order_id='fixed1'").fetchone()[0], 0)
            self.assertEqual(c.execute("SELECT status FROM auctions WHERE id='auction1'").fetchone()[0], "SOLD")
            self.assertEqual(c.execute("SELECT frozen FROM users WHERE id='student2'").fetchone()[0], 0)
            self.assertEqual(c.execute("SELECT COUNT(*) FROM orders WHERE source_auction='auction1'").fetchone()[0], 1)

    def test_cloud_decision_mismatch_fails_before_money_moves(self):
        class BadJudge:
            source = "TEST"

            def judge(self, payload):
                decision = evaluate_bid(payload)
                decision["minimum_cents"] += 1
                return decision

        service = AuctionService(self.db, self.clock, BadJudge())
        with self.assertRaises(BusinessError) as caught:
            service.bid("student2", "auction1", 11000, "bad-cloud")
        self.assertEqual(caught.exception.code, "CLOUD_RESPONSE")
        with self.db.connect() as c:
            self.assertEqual(tuple(c.execute("SELECT available,frozen FROM users WHERE id='student2'").fetchone()), (95000, 0))

    def test_rule_rejects_missing_timezone_and_handles_exact_extension_boundary(self):
        payload = {"auction": {"version": 1, "current_cents": 10000, "increment_cents": 1000,
                               "ends_at": "2026-11-27T12:00:00+08:00", "seller_id": "seller", "status": "ACTIVE"},
                   "bidder_id": "buyer", "bidder_role": "student", "amount_cents": 11000,
                   "now": "2026-11-27T11:55:00+08:00"}
        result = evaluate_bid(payload)
        self.assertTrue(result["accepted"])
        self.assertTrue(result["extended"])
        payload["now"] = "2026-11-27T11:55:00"
        self.assertEqual(evaluate_bid(payload)["code"], "INVALID_RULE_INPUT")

    def test_ten_moderation_examples_and_duplicate_attempts_export_as_separate_rows(self):
        words = ["代开发票", "考试答案"]
        moderation = ModerationService(self.db, self.clock, self.service, words)
        cases = [
            ("普通台灯", "宿舍自用，功能正常", True),
            ("复习资料", "不含答案", True),
            ("复习资料", "附考试答案", False),
            ("资料", "可代开发票", False),
            ("资料", "代开\u3000发票", True),
            ("考试答案整理", "无其他说明", False),
            ("台灯", "灯泡刚换，九成新", True),
            ("资料", "考 试答案", True),
            ("资料", "发票可提供", True),
            ("资料", "旧书一本", True),
        ]
        outcomes = []
        for index, (title, description, expected) in enumerate(cases):
            outcomes.append(moderation.submit("student2", f"p{index}", "1", title, description)["can_submit"])
        self.assertEqual(outcomes, [case[2] for case in cases])
        first = moderation.submit("student2", "duplicate", "1", "考试答案", "命中")
        second = moderation.submit("student2", "duplicate", "1", "考试答案", "命中")
        self.assertNotEqual(first["record_id"], second["record_id"])
        exported = moderation.export_csv("admin")
        rows = list(csv.reader(io.StringIO(exported.decode("utf-8-sig"))))
        self.assertEqual(len(rows), 1 + 5)
        self.assertEqual(sum(row[3] == "duplicate" for row in rows[1:]), 2)

    def test_moderation_admin_filter_and_csv_formula_protection(self):
        moderation = ModerationService(self.db, self.clock, self.service, ["考试答案"])
        moderation.submit("student2", "=1+1", "1", "考试答案", "")
        with self.assertRaises(BusinessError) as caught:
            moderation.records("student2")
        self.assertEqual(caught.exception.code, "FORBIDDEN")
        content = moderation.export_csv("admin", word="考试")
        rows = list(csv.reader(io.StringIO(content.decode("utf-8-sig"))))
        self.assertEqual(rows[1][3], "'=1+1")
        self.assertEqual(moderation.records("admin", user_id="student3"), [])

    def test_asset_permissions_expiry_contract_and_upload_confirmation(self):
        class Store:
            def __init__(self):
                self.calls = []

            def sign(self, method, key, ttl, content_type=None):
                self.calls.append((method, key, ttl, content_type))
                return f"https://objects.invalid/{method}/{key}?ttl={ttl}"

            def exists(self, key, content_type):
                return True

        store = Store()
        assets = AssetService(self.db, self.service, store)
        upload = assets.upload_link("student2", "STUDENT_CARD", "image/png")
        self.assertEqual(upload["expires_in"], 120)
        with self.assertRaises(BusinessError) as caught:
            assets.download_link("student3", upload["asset_id"])
        self.assertEqual(caught.exception.code, "FORBIDDEN")
        self.assertEqual(assets.confirm("student2", upload["asset_id"])["status"], "READY")
        download = assets.download_link("student2", upload["asset_id"], 60)
        self.assertEqual(download["expires_in"], 60)
        self.assertEqual(store.calls[0][0], "PUT")
        self.assertEqual(store.calls[1][0], "GET")


if __name__ == "__main__":
    unittest.main()
