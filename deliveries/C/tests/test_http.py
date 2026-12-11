import json
from http.server import ThreadingHTTPServer
import threading
import urllib.error
import urllib.request
from campus_c.assets import AssetService
from campus_c.server import build_handler
from tests.test_core import Fixture


class HttpTests(Fixture):
    def setUp(self):
        super().setUp()
        assets = AssetService(self.db, self.service)
        self.server = ThreadingHTTPServer(('127.0.0.1',0),build_handler(self.db,self.service,self.mod,assets,{'student-test':'student2','admin-test':'admin'},'task-test'))
        self.thread = threading.Thread(target=self.server.serve_forever,daemon=True)
        self.thread.start()
        self.base = f'http://127.0.0.1:{self.server.server_port}'

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)
        super().tearDown()

    def request(self,path,body=None,token='student-test',headers=None):
        data=json.dumps(body).encode() if body is not None else None
        request=urllib.request.Request(self.base+path,data,{'Authorization':'Bearer '+token,'Content-Type':'application/json',**(headers or {})})
        try:
            response=urllib.request.urlopen(request,timeout=3)
        except urllib.error.HTTPError as error:
            response=error
        with response:
            return response.status,response.read(),response.headers

    def test_health_static_and_authentication(self):
        self.assertEqual(self.request('/health',token='')[0],200)
        self.assertEqual(self.request('/',token='')[0],200)
        self.assertEqual(self.request('/api/state',token='')[0],401)
        status,raw,_=self.request('/api/state')
        state=json.loads(raw)
        self.assertEqual(status,200)
        self.assertEqual([r['id'] for r in state['wallets']],['student2'])

    def test_bid_contract_and_duplicate_http(self):
        headers={'Idempotency-Key':'http-idem'}
        status,raw,_=self.request('/api/auctions/auction1/bids',{'amount_cents':11000},headers=headers)
        self.assertEqual(status,200)
        self.assertTrue(json.loads(raw)['committed'])
        self.assertEqual(self.request('/api/auctions/auction1/bids',{'amount_cents':11000},headers=headers)[1],raw)
        self.assertEqual(self.count('bids'),1)

    def test_permission_and_internal_task(self):
        self.assertEqual(self.request('/api/clock',{'now':'2026-11-27T11:56:00+08:00'})[0],403)
        self.assertEqual(self.request('/api/internal/maintenance',{})[0],403)
        first=self.request('/api/internal/maintenance',{},token='',headers={'X-Task-Key':'task-test'})
        self.assertEqual(json.loads(first[1])['fixed_orders']['expired'],['fixed1'])
        second=self.request('/api/maintenance',{},token='admin-test')
        self.assertEqual(json.loads(second[1])['fixed_orders']['expired'],[])

    def test_moderation_export_same_filter(self):
        body={'product_id':'demo','revision':'1','title':'考试答案'}
        self.request('/api/moderation/submit',body)
        self.request('/api/moderation/submit',body)
        status,raw,headers=self.request('/api/moderation/export?word=%E8%80%83%E8%AF%95%E7%AD%94%E6%A1%88',token='admin-test')
        self.assertEqual(status,200)
        self.assertIn('attachment;',headers['Content-Disposition'])
        self.assertEqual(len(raw.decode('utf-8-sig').splitlines()),3)
        self.assertEqual(self.request('/api/moderation/records')[0],403)

    def test_obs_missing_and_invalid_json(self):
        status,raw,_=self.request('/api/assets/upload-link',{'purpose':'STUDENT_CARD','content_type':'image/png'})
        self.assertEqual(status,503)
        self.assertEqual(json.loads(raw)['code'],'OBS_NOT_CONFIGURED')
        self.assertEqual(self.request('/api/auctions/auction1/bids',{'amount_cents':110.00})[0],400)
