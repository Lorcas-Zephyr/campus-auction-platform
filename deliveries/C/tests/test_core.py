import csv
import io
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch
from campus_c.assets import AssetService
from campus_c.audit import audit
from campus_c.clock import Clock
from campus_c.cloud import LocalJudge
from campus_c.db import Database
from campus_c.errors import BusinessError
from campus_c.moderation import ModerationService
from campus_c.rules import evaluate_bid, iso, parse_time
from campus_c.seed import seed
from campus_c.service import AuctionService
from cloud.bid_handler import handler


class Fixture(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.db = Database(Path(self.temp.name) / 'test.db')
        self.clock = Clock(self.db, simulation=True)
        seed(self.db, self.clock)
        self.service = AuctionService(self.db, self.clock, LocalJudge())
        self.mod = ModerationService(self.db, self.clock, self.service, ['代开发票', '考试答案'])

    def tearDown(self):
        self.temp.cleanup()

    def row(self, table, key):
        with self.db.connect() as c:
            return dict(c.execute(f'SELECT * FROM {table} WHERE id=?', (key,)).fetchone())

    def count(self, table):
        with self.db.connect() as c:
            return c.execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0]

    def assertCode(self, code, function, *args):
        with self.assertRaises(BusinessError) as cm:
            function(*args)
        self.assertEqual(code, cm.exception.code)


class BidTests(Fixture):
    def test_105_rejected_110_reserved(self):
        before = self.row('users', 'student2')
        low = self.service.bid('student2', 'auction1', 10500, 'low')
        self.assertEqual(low['cloud']['code'], 'BID_TOO_LOW')
        self.assertEqual(before, self.row('users', 'student2'))
        result = self.service.bid('student2', 'auction1', 11000, 'ok')
        self.assertTrue(result['committed'])
        after = self.row('users', 'student2')
        self.assertEqual(after['available'], before['available'] - 11000)
        self.assertEqual(after['frozen'], 11000)
        self.assertTrue(audit(self.db)['ok'])

    def test_extension_at_1156(self):
        self.clock.set('2026-11-27T11:56:00+08:00')
        result = self.service.bid('student2', 'auction1', 11000, 'extend')
        self.assertTrue(result['cloud']['extended'])
        self.assertEqual(parse_time(result['cloud']['ends_at']), parse_time('2026-11-27T12:01:00+08:00'))

    def test_no_extension_at_1150(self):
        result = self.service.bid('student2', 'auction1', 11000, 'early')
        self.assertFalse(result['cloud']['extended'])

    def test_exact_5_minutes(self):
        self.clock.set('2026-11-27T11:55:00+08:00')
        result = self.service.bid('student2', 'auction1', 11000, 'edge')
        self.assertTrue(result['cloud']['extended'])
        self.assertEqual(parse_time(result['cloud']['ends_at']), parse_time('2026-11-27T12:00:00+08:00'))

    def test_seller_and_admin_forbidden(self):
        self.assertEqual(self.service.bid('student1','auction1',11000,'self')['cloud']['code'],'SELF_BID')
        self.assertCode('FORBIDDEN', self.service.bid, 'admin','auction1',11000,'admin')
        self.assertEqual(self.count('bids'), 0)

    def test_ended_at_exact_deadline(self):
        self.clock.set('2026-11-27T12:00:00+08:00')
        result = self.service.bid('student2','auction1',11000,'late')
        self.assertEqual(result['cloud']['code'],'AUCTION_ENDED')
        self.assertEqual(self.count('holds'),0)

    def test_duplicate_bid_and_different_body(self):
        result = self.service.bid('student2','auction1',11000,'same')
        ledger = self.count('ledger')
        self.assertEqual(result,self.service.bid('student2','auction1',11000,'same'))
        self.assertEqual(ledger,self.count('ledger'))
        self.assertCode('IDEMPOTENCY_CONFLICT',self.service.bid,'student2','auction1',12000,'same')
        self.assertCode('IDEMPOTENCY_CONFLICT',self.service.bid,'student2','auction2',11000,'same')

    def test_same_person_increases_only_total_held(self):
        before = self.row('users','student2')['available']
        self.service.bid('student2','auction1',11000,'a')
        self.service.bid('student2','auction1',12000,'b')
        u = self.row('users','student2')
        self.assertEqual((u['available'],u['frozen']),(before-12000,12000))
        self.assertTrue(audit(self.db)['ok'])

    def test_overtaken_release(self):
        before = self.row('users','student2')['available']
        self.service.bid('student2','auction1',11000,'a')
        self.service.bid('student3','auction1',12000,'b')
        self.assertEqual(self.row('users','student2')['available'],before)
        self.assertEqual(self.row('users','student2')['frozen'],0)
        self.assertTrue(audit(self.db)['ok'])

    def test_insufficient_funds_rolls_back_release(self):
        self.service.bid('student2','auction1',11000,'a')
        before = self.row('users','student2')
        ledger = self.count('ledger')
        self.assertCode('INSUFFICIENT_FUNDS',self.service.bid,'student3','auction1',100001,'poor')
        self.assertEqual(before,self.row('users','student2'))
        self.assertEqual(self.count('ledger'),ledger)
        self.assertEqual(self.row('auctions','auction1')['current_cents'],11000)

    def test_fixed_escrow_not_available_for_bidding(self):
        self.assertEqual(self.row('users','student2')['available'],95000)
        self.assertCode('INSUFFICIENT_FUNDS',self.service.bid,'student2','auction1',96000,'escrow')
        self.assertEqual(self.count('bids'),0)

    def test_write_failure_rolls_back_all_money(self):
        before = self.row('users','student2')
        with patch.object(self.service.ledger,'post',side_effect=RuntimeError('injected fault')):
            with self.assertRaises(RuntimeError):
                self.service.bid('student2','auction1',11000,'fault')
        self.assertEqual(before,self.row('users','student2'))
        self.assertEqual(self.count('bids'),0)
        self.assertEqual(self.count('holds'),0)

    def test_cloud_failure_leaves_balance(self):
        with patch.object(self.service.judge,'judge',side_effect=BusinessError('CLOUD_UNAVAILABLE','offline',503)):
            self.assertCode('CLOUD_UNAVAILABLE',self.service.bid,'student2','auction1',11000,'offline')
        self.assertEqual(self.count('bids'),0)
        self.assertEqual(self.row('users','student2')['available'],95000)

    def test_malformed_cloud_response_is_rejected(self):
        with patch.object(self.service.judge,'judge',return_value={'accepted':'true','code':'OK'}):
            self.assertCode('CLOUD_RESPONSE',self.service.bid,'student2','auction1',11000,'bad')
        self.assertEqual(self.count('bids'),0)

    def test_invalid_money_and_key(self):
        for amount in [True, 110.0, -1, '11000', None]:
            self.assertCode('INVALID_AMOUNT',self.service.bid,'student2','auction1',amount,'x')
        self.assertCode('INVALID_KEY',self.service.bid,'student2','auction1',11000,'')

    def test_concurrent_duplicate_commits_once(self):
        barrier = threading.Barrier(2)
        original = evaluate_bid
        class Judge:
            source='LOCAL_TEST'
            def judge(self, payload):
                barrier.wait(timeout=5)
                return original(payload)
        self.service.judge = Judge()
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures=[pool.submit(self.service.bid,'student2','auction1',11000,'same') for _ in range(2)]
            results=[f.result(timeout=10) for f in futures]
        self.assertEqual(results[0],results[1])
        self.assertEqual(self.count('bids'),1)
        self.assertTrue(audit(self.db)['ok'])

    def test_version_conflict_rejudges(self):
        original = self.service.judge.judge
        calls=[]
        def judge(payload):
            calls.append(payload['auction']['version'])
            if len(calls)==1:
                with self.db.transaction() as c:
                    c.execute("UPDATE auctions SET current_cents=12000,version=version+1 WHERE id='auction1'")
            return original(payload)
        with patch.object(self.service.judge,'judge',side_effect=judge):
            result=self.service.bid('student2','auction1',11000,'conflict')
        self.assertEqual(calls,[0,1])
        self.assertFalse(result['committed'])
        self.assertEqual(self.count('holds'),0)


class TaskTests(Fixture):
    def test_expiration_refund_unlock_credit_and_idempotency(self):
        first=self.service.run_maintenance()
        self.assertEqual(first['fixed_orders']['expired'],['fixed1'])
        self.assertEqual(self.row('orders','fixed1')['status'],'EXPIRED')
        self.assertEqual(self.row('products','product-fixed1')['locked'],0)
        self.assertEqual(self.row('users','student2')['available'],100000)
        self.assertEqual(self.row('users','student2')['credit'],80)
        count=self.count('ledger')
        self.assertEqual(self.service.run_maintenance()['fixed_orders']['expired'],[])
        self.assertEqual(self.count('ledger'),count)
        self.assertTrue(audit(self.db)['ok'])

    def test_not_yet_expired_and_paid_orders_skipped(self):
        self.clock.set('2026-11-27T11:48:59+08:00')
        self.assertEqual(self.service.expire_orders()['expired'],[])
        with self.db.transaction() as c:
            c.execute("UPDATE orders SET status='PAID' WHERE id='fixed1'")
        self.clock.set('2026-11-27T12:00:00+08:00')
        self.assertEqual(self.service.expire_orders()['expired'],[])

    def test_auction_settlement_idempotent_and_other_users_released(self):
        self.service.bid('student2','auction1',11000,'a')
        self.service.bid('student3','auction1',12000,'b')
        self.clock.set('2026-11-27T12:00:00+08:00')
        result=self.service.close_due_auctions()
        self.assertEqual(set(result['closed']),{'auction1','auction2'})
        self.assertEqual(self.row('auctions','auction1')['status'],'SOLD')
        self.assertEqual(self.row('auctions','auction2')['status'],'UNSOLD')
        self.assertEqual(self.row('users','student3')['frozen'],0)
        self.assertEqual(self.row('orders','auction-auction1')['status'],'AWAITING_SHIPMENT')
        count=self.count('ledger')
        self.assertEqual(self.service.close_due_auctions()['closed'],[])
        self.assertEqual(self.count('ledger'),count)
        self.assertTrue(audit(self.db)['ok'])

    def test_bad_escrow_rolls_back_and_reports(self):
        with self.db.transaction() as c:
            c.execute("UPDATE escrow SET amount_cents=1 WHERE order_id='fixed1'")
        result=self.service.expire_orders()
        self.assertEqual(result['errors'][0]['code'],'ESCROW_MISMATCH')
        self.assertEqual(self.row('orders','fixed1')['status'],'PENDING_PAYMENT')

    def test_clock_restricted(self):
        self.assertCode('CLOCK_DISABLED',Clock(self.db).set,'2026-11-27T11:56:00+08:00')
        with self.assertRaises(ValueError):
            self.clock.set('2026-11-27 11:56:00')

    def test_seed_restart_does_not_reset(self):
        self.service.bid('student2','auction1',11000,'a')
        count=self.count('ledger')
        seed(self.db,self.clock)
        self.assertEqual(self.count('ledger'),count)
        self.assertEqual(self.row('users','student2')['frozen'],11000)


class ModerationTests(Fixture):
    def test_at_least_ten_groups_from_fixture(self):
        cases=json.loads((Path(__file__).parent/'moderation_cases.json').read_text(encoding='utf-8'))
        self.assertGreaterEqual(len(cases),10)
        for case in cases:
            with self.subTest(case['id']):
                result=self.mod.submit('student2','product-x','1',case['title'],case['description'])
                self.assertEqual(result['hit_words'],case['expected_words'])
                self.assertEqual(result['can_submit'],not case['expected_words'])

    def test_repeated_hits_two_export_rows(self):
        for _ in range(2):
            self.mod.submit('student2','product-x','1','考试答案','')
        rows=self.mod.records('admin',word='考试答案')
        exported=list(csv.reader(io.StringIO(self.mod.export_csv('admin',word='考试答案').decode('utf-8-sig'))))
        self.assertEqual(len(rows),2)
        self.assertEqual(len(exported),3)
        self.assertNotEqual(exported[1][0],exported[2][0])

    def test_changed_text_can_submit_without_new_record(self):
        self.mod.submit('student2','p','1','考试答案','')
        self.assertTrue(self.mod.submit('student2','p','2','二手教材','无笔记')['can_submit'])
        self.assertEqual(self.count('moderation_records'),1)

    def test_permissions_filters_and_formula_escape(self):
        self.mod.submit('student2','=HYPERLINK(1)','1','考试答案','')
        self.mod.submit('student3','p','1','代开发票','')
        self.assertCode('FORBIDDEN',self.mod.records,'student2')
        self.assertEqual(len(self.mod.records('admin',user_id='student2')),1)
        data=self.mod.export_csv('admin').decode('utf-8-sig')
        self.assertIn("'=HYPERLINK(1)",data)
        self.assertEqual(self.mod.records('admin',start='2026-11-28T00:00:00+08:00'),[])


class FakeStore:
    def sign(self, method, key, ttl, content_type=None):
        return f'https://fake.invalid/{key}?method={method}&ttl={ttl}'
    def exists(self, key, content_type):
        return True


class AssetTests(Fixture):
    def test_private_card_permission_and_confirm(self):
        assets=AssetService(self.db,self.service,FakeStore())
        upload=assets.upload_link('student1','STUDENT_CARD','image/png',1)
        asset=upload['asset_id']
        self.assertCode('UPLOAD_INCOMPLETE',assets.download_link,'student1',asset)
        assets.confirm('student1',asset)
        self.assertCode('FORBIDDEN',assets.download_link,'student2',asset)
        self.assertEqual(assets.download_link('admin',asset,1)['expires_in'],1)
        self.assertIn('method=GET',assets.download_link('student1',asset)['url'])

    def test_missing_cloud_is_not_fake_success(self):
        assets=AssetService(self.db,self.service)
        self.assertCode('OBS_NOT_CONFIGURED',assets.upload_link,'student1','PRODUCT_IMAGE','image/png')
        self.assertEqual(self.count('assets'),0)

    def test_file_type_ttl_and_failed_confirmation(self):
        assets=AssetService(self.db,self.service,FakeStore())
        self.assertCode('INVALID_TYPE',assets.upload_link,'student1','PRODUCT_IMAGE','text/html')
        self.assertCode('INVALID_TTL',assets.upload_link,'student1','PRODUCT_IMAGE','image/png',301)
        asset=assets.upload_link('student1','PRODUCT_IMAGE','image/png')['asset_id']
        with patch.object(assets.store,'exists',return_value=False):
            self.assertCode('UPLOAD_INCOMPLETE',assets.confirm,'student1',asset)


class CloudHandlerTests(unittest.TestCase):
    def test_auth_and_real_handler_contract(self):
        payload={'auction':{'seller_id':'s1','status':'ACTIVE','current_cents':10000,'increment_cents':1000,'version':0,'ends_at':'2026-11-27T12:00:00+08:00'},'bidder_id':'s2','bidder_role':'student','amount_cents':11000,'now':'2026-11-27T11:56:00+08:00'}
        with patch.dict(os.environ,{'C_FUNCTION_SECRET':'test-only-secret'}):
            self.assertEqual(handler({'headers':{},'body':json.dumps(payload)},None)['statusCode'],403)
            result=handler({'headers':{'X-Service-Key':'test-only-secret'},'body':json.dumps(payload)},None)
        result=json.loads(result['body'])
        self.assertTrue(result['accepted'])
        self.assertEqual(parse_time(result['ends_at']),parse_time('2026-11-27T12:01:00+08:00'))

    def test_bad_rules_input(self):
        self.assertEqual(evaluate_bid({})['code'],'INVALID_RULE_INPUT')


if __name__=='__main__':
    unittest.main()
