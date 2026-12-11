import sys, unittest, tempfile, threading, json, urllib.request, urllib.error
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import server as s

class BusinessTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(); self.old=s.DB
        s.DB=Path(self.tmp.name)/'test.db'; s.initialize()
    def tearDown(self): s.DB=self.old; self.tmp.cleanup()
    def run_action(self,uid,a,d):
        with s.connect() as c:
            c.execute('BEGIN IMMEDIATE'); return s.mutate(c,uid,a,d)
    def product(self,uid=2):
        return self.run_action(uid,'save_product',dict(title='测试书',description='完整可用',category='图书',mode='FIXED',price=5000,increment=0))['id']
    def rejects(self,uid,a,d):
        with self.assertRaises(s.BusinessError): self.run_action(uid,a,d)
    def test_review_version_and_rejection(self):
        p=self.product(); self.run_action(2,'submit_product',{'id':p})
        self.rejects(2,'review_product',dict(id=p,version=1,decision='APPROVE'))
        self.rejects(4,'review_product',dict(id=p,version=1,decision='REJECT',reason=''))
        self.run_action(4,'review_product',dict(id=p,version=1,decision='REJECT',reason='请补充信息'))
        self.rejects(2,'submit_product',{'id':p})
        self.run_action(2,'save_product',dict(id=p,version=1,title='修订书',description='补充资料',category='图书',mode='FIXED',price=5000))
        self.run_action(2,'submit_product',{'id':p})
        self.rejects(4,'review_product',dict(id=p,version=1,decision='APPROVE'))
        self.run_action(4,'review_product',dict(id=p,version=2,decision='APPROVE'))
        with s.connect() as c:
            self.assertEqual(s.get(c,'products',p)['state'],'ON_SALE')
            self.assertEqual(c.execute('SELECT count(*) FROM reviews WHERE product_id=?',(p,)).fetchone()[0],2)
    def test_unverified_and_credit_boundary(self):
        p=self.product(3); self.rejects(3,'submit_product',{'id':p})
        p=self.product()
        with s.connect() as c:c.execute('UPDATE users SET credit=60 WHERE id=2')
        self.run_action(2,'submit_product',{'id':p})
        p=self.product()
        with s.connect() as c:c.execute('UPDATE users SET credit=40 WHERE id=2')
        self.rejects(2,'submit_product',{'id':p})
    def test_category_money_ownership(self):
        for category in ['药品','证件']:
            self.rejects(2,'save_product',dict(title='商品',description='描述',category=category,mode='FIXED',price=100))
        self.rejects(2,'save_product',dict(title='商品',description='描述',category='图书',mode='FIXED',price=1.5))
        p=self.product();self.rejects(1,'submit_product',{'id':p})
    def test_withdraw_idempotency(self):
        req={'amount':5000,'event_key':'withdraw-test-001'}
        r=self.run_action(1,'withdraw',req);self.assertEqual((r['fee'],r['net']),(100,4900))
        self.run_action(1,'withdraw',req)
        with s.connect() as c:
            self.assertEqual(s.get(c,'users',1)['balance'],45000)
            self.assertEqual(c.execute('SELECT count(*) FROM withdrawals').fetchone()[0],1)
        self.rejects(1,'withdraw',dict(amount=6000,event_key=req['event_key']))
        self.rejects(4,'withdraw',dict(amount=5000,event_key='admin-001'))
    def test_withdraw_balance_and_minimum(self):
        self.rejects(1,'withdraw',dict(amount=4999,event_key='minimum-001'))
        self.rejects(1,'withdraw',dict(amount=50001,event_key='balance-001'))
        with s.connect() as c:c.execute('UPDATE users SET balance=4999 WHERE id=1')
        self.rejects(1,'withdraw',dict(amount=5000,event_key='minimum-002'))
    def test_rating_exactly_once(self):
        self.rejects(2,'rate',dict(order_id=1,positive=True,content='很好'))
        self.rejects(1,'rate',dict(order_id=2,positive=True,content='很好'))
        self.run_action(1,'rate',dict(order_id=1,positive=True,content='很好'))
        self.rejects(1,'rate',dict(order_id=1,positive=True,content='很好'))
        with s.connect() as c:self.assertEqual(s.get(c,'users',2)['credit'],101)
    def test_all_dispute_splits_and_repeat(self):
        for order,decision,refund in [(2,'FULL_REFUND',10000),(3,'PARTIAL_REFUND',3000),(4,'PAY_SELLER',0)]:
            self.run_action(1,'dispute',dict(order_id=order,content='买家说明'))
            with s.connect() as c: ident=c.execute('SELECT id FROM disputes WHERE order_id=?',(order,)).fetchone()[0]
            self.rejects(4,'resolve',dict(id=ident,decision=decision,refund=refund))
            self.run_action(2,'dispute',dict(order_id=order,content='卖家说明'))
            with s.connect() as c: before=sum(r[0] for r in c.execute('SELECT balance FROM users'))+sum(r[0] for r in c.execute('SELECT escrow FROM orders'))
            self.rejects(1,'resolve',dict(id=ident,decision=decision,refund=refund))
            r=self.run_action(4,'resolve',dict(id=ident,decision=decision,refund=refund))
            self.assertEqual((r['refund'],r['seller']),(refund,10000-refund))
            self.rejects(4,'resolve',dict(id=ident,decision=decision,refund=refund))
            with s.connect() as c:
                after=sum(r[0] for r in c.execute('SELECT balance FROM users'))+sum(r[0] for r in c.execute('SELECT escrow FROM orders'))
                self.assertEqual(before,after)
    def test_refund_out_of_range_and_stranger(self):
        self.rejects(3,'dispute',dict(order_id=2,content='无权'))
        for uid in [1,2]:self.run_action(uid,'dispute',dict(order_id=2,content='说明'))
        with s.connect() as c: ident=c.execute('SELECT id FROM disputes').fetchone()[0]
        for n in [-1,0,10000,10001]:self.rejects(4,'resolve',dict(id=ident,decision='PARTIAL_REFUND',refund=n))
    def test_http_login_state_and_static(self):
        http=s.ThreadingHTTPServer(('127.0.0.1',0),s.Handler)
        thread=threading.Thread(target=http.serve_forever,daemon=True);thread.start()
        base='http://127.0.0.1:'+str(http.server_address[1])
        try:
            with urllib.request.urlopen(base+'/') as r:self.assertIn('校园集市',r.read().decode())
            with self.assertRaises(urllib.error.HTTPError) as caught:urllib.request.urlopen(base+'/api/state')
            self.assertEqual(caught.exception.code,401)
            req=urllib.request.Request(base+'/api/login',data=json.dumps({'user_id':1,'password':'demo123'}).encode(),headers={'Content-Type':'application/json'})
            with urllib.request.urlopen(req) as r:token=json.load(r)['token']
            req=urllib.request.Request(base+'/api/state',headers={'Authorization':'Bearer '+token})
            with urllib.request.urlopen(req) as r:data=json.load(r)
            self.assertEqual(data['user']['id'],1)
            self.assertTrue(all(o['buyer_id']==1 or o['seller_id']==1 for o in data['orders']))
        finally:http.shutdown();http.server_close();thread.join();s.SESSIONS.clear()

if __name__=='__main__': unittest.main(verbosity=2)
