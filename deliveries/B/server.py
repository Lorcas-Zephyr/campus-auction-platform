"""B module teaching demo. Python 3.10+, standard library only."""
import json, sqlite3, secrets, threading
from pathlib import Path
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from datetime import datetime, timezone

ROOT = Path(__file__).parent
DB = ROOT / 'demo.sqlite3'
SESSIONS = {}
LOCK = threading.RLock()

class BusinessError(Exception): pass
def require(ok, msg):
    if not ok: raise BusinessError(msg)
class Connection(sqlite3.Connection):
    def __exit__(self,*args):
        try: return super().__exit__(*args)
        finally: self.close()
def connect():
    c = sqlite3.connect(DB,factory=Connection)
    c.row_factory = sqlite3.Row
    c.execute('PRAGMA foreign_keys=ON')
    return c
def initialize():
    with connect() as c:
        c.executescript('''
        CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,name TEXT,role TEXT,verified INTEGER,credit INTEGER,balance INTEGER,frozen INTEGER DEFAULT 0);
        CREATE TABLE IF NOT EXISTS products(id INTEGER PRIMARY KEY,seller_id INTEGER REFERENCES users(id),title TEXT,description TEXT,category TEXT,mode TEXT,price INTEGER,increment INTEGER,end_at TEXT,image_key TEXT,state TEXT,version INTEGER DEFAULT 1,reason TEXT DEFAULT '');
        CREATE TABLE IF NOT EXISTS reviews(id INTEGER PRIMARY KEY,product_id INTEGER,version INTEGER,reviewer INTEGER,decision TEXT,reason TEXT,created TEXT,UNIQUE(product_id,version));
        CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY,product_id INTEGER,buyer_id INTEGER,seller_id INTEGER,amount INTEGER,state TEXT,escrow INTEGER);
        CREATE TABLE IF NOT EXISTS ratings(id INTEGER PRIMARY KEY,order_id INTEGER UNIQUE,author INTEGER,positive INTEGER,content TEXT);
        CREATE TABLE IF NOT EXISTS withdrawals(id INTEGER PRIMARY KEY,user_id INTEGER,amount INTEGER,fee INTEGER,net INTEGER,state TEXT,event_key TEXT UNIQUE);
        CREATE TABLE IF NOT EXISTS disputes(id INTEGER PRIMARY KEY,order_id INTEGER UNIQUE,buyer_text TEXT DEFAULT '',seller_text TEXT DEFAULT '',state TEXT DEFAULT 'OPEN',decision TEXT,refund INTEGER);
        CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY,event_key TEXT UNIQUE,kind TEXT,payload TEXT,created TEXT);
        ''')
        if c.execute('SELECT count(*) FROM users').fetchone()[0]: return
        c.executemany('INSERT INTO users VALUES(?,?,?,?,?,?,?)',[(1,'买家小林','student',1,100,50000,0),(2,'卖家小周','student',1,100,20000,0),(3,'未认证小陈','student',0,100,20000,0),(4,'管理员','admin',1,100,0,0)])
        c.executemany('INSERT INTO products VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',[
            (1,2,'九成新机械键盘','宿舍自用，功能正常，可校内面交。','数码','FIXED',8000,0,'','','ON_SALE',1,''),
            (2,2,'入门摄影相机','附充电器，可现场验机。','数码','AUCTION',10000,1000,'2026-12-01T12:00','','ON_SALE',1,''),
            (3,2,'高等数学教材','无缺页，少量笔记。','图书','FIXED',2500,0,'','','PENDING',1,''),
            (4,2,'订单演示耳机','用于评价及维权验收。','数码','FIXED',10000,0,'','','ENDED',1,'')])
        c.executemany('INSERT INTO orders VALUES(?,?,?,?,?,?,?)',[(1,4,1,2,10000,'DELIVERED',0),(2,4,1,2,10000,'SHIPPED',10000),(3,4,1,2,10000,'SHIPPED',10000),(4,4,1,2,10000,'SHIPPED',10000)])

def now(): return datetime.now(timezone.utc).isoformat()
def event(c,key,kind,payload):
    c.execute('INSERT INTO events(event_key,kind,payload,created) VALUES(?,?,?,?)',(key,kind,json.dumps(payload,ensure_ascii=False),now()))
def amount(v):
    require(type(v) is int and v>0,'金额必须是正整数分')
    return v
def get(c,table,ident):
    require(table in {'users','products','orders','disputes'},'无效资源')
    r=c.execute(f'SELECT * FROM {table} WHERE id=?',(ident,)).fetchone()
    require(r is not None,'记录不存在')
    return dict(r)

def mutate(c,uid,action,d):
    u=get(c,'users',uid)
    if action=='save_product':
        require(u['role']=='student','管理员不得参与买卖')
        title=str(d.get('title','')).strip(); desc=str(d.get('description','')).strip()
        require(1<=len(title)<=80 and 1<=len(desc)<=2000,'标题限 1–80 字，描述限 1–2000 字')
        require(d.get('category') in ['数码','图书','生活','运动','其他'],'禁止发布证件、药品或未知类别')
        require(d.get('mode') in ['FIXED','AUCTION'],'交易模式不合法')
        price=amount(d.get('price')); inc=d.get('increment',0); end=d.get('end_at','')
        if d['mode']=='AUCTION':
            amount(inc)
            try: valid=datetime.fromisoformat(end)>datetime.now()
            except (ValueError,TypeError): valid=False
            require(valid,'竞拍结束时间必须晚于当前时间')
        image=str(d.get('image_key','')).strip()
        require(not image or (image.startswith('products/') and '..' not in image and len(image)<256),'请填写 C 返回的 products/ 对象键')
        ident=d.get('id')
        vals=(title,desc,d['category'],d['mode'],price,inc,end,image)
        if ident:
            p=get(c,'products',ident)
            require(p['seller_id']==uid,'只能修改本人商品')
            require(p['state'] in ['DRAFT','REJECTED'],'只能编辑草稿或已驳回商品')
            require(d.get('version')==p['version'],'商品版本冲突，请刷新')
            c.execute('UPDATE products SET title=?,description=?,category=?,mode=?,price=?,increment=?,end_at=?,image_key=?,state=\'DRAFT\',version=version+1,reason=\'\' WHERE id=?',(*vals,ident))
        else:
            ident=c.execute('INSERT INTO products(seller_id,title,description,category,mode,price,increment,end_at,image_key,state) VALUES(?,?,?,?,?,?,?,?,?,\'DRAFT\')',(uid,*vals)).lastrowid
        return {'id':ident}
    if action=='submit_product':
        p=get(c,'products',d['id'])
        require(p['seller_id']==uid and u['role']=='student','只能提交本人商品')
        require(u['verified']==1,'学生证未通过审核，不得发布')
        require(u['credit']>=60,'信用低于 60 分，不得发布')
        require(p['state']=='DRAFT','请先保存修改后的草稿，再提交审核')
        c.execute("UPDATE products SET state='PENDING' WHERE id=?",(p['id'],))
        return {'message':'已提交审核；违禁词扫描待对接 C 服务'}
    if action=='review_product':
        require(u['role']=='admin','仅管理员可审核')
        p=get(c,'products',d['id'])
        require(p['seller_id']!=uid,'不得审核自己的商品')
        require(p['state']=='PENDING' and d.get('version')==p['version'],'审核状态或版本已变化')
        require(d.get('decision') in ['APPROVE','REJECT'],'审核决定无效')
        reason=str(d.get('reason','')).strip()
        require(d['decision']!='REJECT' or 1<=len(reason)<=500,'驳回必须填写理由，最多 500 字')
        c.execute('INSERT INTO reviews(product_id,version,reviewer,decision,reason,created) VALUES(?,?,?,?,?,?)',(p['id'],p['version'],uid,d['decision'],reason,now()))
        c.execute('UPDATE products SET state=?,reason=? WHERE id=?',('ON_SALE' if d['decision']=='APPROVE' else 'REJECTED',reason,p['id']))
        return {'message':'审核完成'}
    if action=='rate':
        o=get(c,'orders',d['order_id'])
        require(uid==o['buyer_id'] and u['role']=='student','仅订单买家可评价')
        require(o['state']=='DELIVERED','确认收货后才可评价')
        require(type(d.get('positive')) is bool,'评价类型不合法')
        content=str(d.get('content','')).strip()
        require(1<=len(content)<=500,'评价内容限 1–500 字')
        require(not c.execute('SELECT 1 FROM ratings WHERE order_id=?',(o['id'],)).fetchone(),'同一订单只能评价一次')
        c.execute('INSERT INTO ratings(order_id,author,positive,content) VALUES(?,?,?,?)',(o['id'],uid,int(d['positive']),content))
        if d['positive']: c.execute('UPDATE users SET credit=credit+1 WHERE id=?',(o['seller_id'],))
        event(c,'rating:'+str(o['id']),'RATING',{'positive':d['positive']})
        return {'message':'评价已保存'}
    if action=='withdraw':
        require(u['role']=='student','管理员不得提现')
        n=amount(d.get('amount')); key=str(d.get('event_key',''))
        require(8<=len(key)<=100,'缺少有效幂等键')
        old=c.execute('SELECT * FROM withdrawals WHERE event_key=?',(key,)).fetchone()
        if old:
            require(old['user_id']==uid and old['amount']==n,'幂等键与请求不一致')
            return dict(old)
        require(u['balance']>=5000,'可用余额满 50 元方可提现')
        require(n>=5000 and n<=u['balance'],'提现金额至少 50 元且不能超过可用余额')
        fee=(n*2+50)//100
        c.execute('UPDATE users SET balance=balance-? WHERE id=?',(n,uid))
        c.execute('INSERT INTO withdrawals(user_id,amount,fee,net,state,event_key) VALUES(?,?,?,?,?,?)',(uid,n,fee,n-fee,'DEMO_COMPLETED',key))
        event(c,'withdraw:'+key,'DEMO_WITHDRAW',{'user':uid,'debit':n,'fee':fee,'net':n-fee})
        return {'amount':n,'fee':fee,'net':n-fee,'message':'本地模拟提现完成'}
    if action=='dispute':
        o=get(c,'orders',d['order_id'])
        require(uid in [o['buyer_id'],o['seller_id']] and u['role']=='student','仅交易双方可提交说明')
        require(o['state'] in ['SHIPPED','DISPUTED'],'当前订单不可维权')
        content=str(d.get('content','')).strip()
        require(1<=len(content)<=2000,'说明限 1–2000 字')
        old=c.execute('SELECT * FROM disputes WHERE order_id=?',(o['id'],)).fetchone()
        require(not old or old['state']=='OPEN','维权已裁决')
        if not old: c.execute('INSERT INTO disputes(order_id) VALUES(?)',(o['id'],))
        col='buyer_text' if uid==o['buyer_id'] else 'seller_text'
        c.execute(f'UPDATE disputes SET {col}=? WHERE order_id=?',(content,o['id']))
        c.execute("UPDATE orders SET state='DISPUTED' WHERE id=?",(o['id'],))
        return {'message':'维权说明已保存'}
    if action=='resolve':
        require(u['role']=='admin','仅管理员可裁决')
        ds=get(c,'disputes',d['id']); o=get(c,'orders',ds['order_id'])
        require(ds['state']=='OPEN' and o['state']=='DISPUTED','已裁决，请勿重复操作')
        require(ds['buyer_text'] and ds['seller_text'],'须等待交易双方提交说明')
        choice=d.get('decision'); require(choice in ['FULL_REFUND','PARTIAL_REFUND','PAY_SELLER'],'裁决无效')
        refund=o['amount'] if choice=='FULL_REFUND' else 0 if choice=='PAY_SELLER' else d.get('refund')
        require(type(refund) is int and 0<=refund<=o['amount'],'退款金额越界')
        require(choice!='PARTIAL_REFUND' or 0<refund<o['amount'],'部分退款必须介于 0 和订单金额之间')
        require(o['escrow']==o['amount'],'平台暂存不足，禁止结算')
        c.execute('UPDATE users SET balance=balance+? WHERE id=?',(refund,o['buyer_id']))
        c.execute('UPDATE users SET balance=balance+? WHERE id=?',(o['amount']-refund,o['seller_id']))
        c.execute("UPDATE orders SET escrow=0,state='RESOLVED' WHERE id=?",(o['id'],))
        c.execute("UPDATE disputes SET state='RESOLVED',decision=?,refund=? WHERE id=?",(choice,refund,ds['id']))
        event(c,'resolve:'+str(ds['id']),'DEMO_RESOLVE',{'escrow_debit':o['amount'],'buyer_credit':refund,'seller_credit':o['amount']-refund})
        return {'message':'本地模拟裁决完成','refund':refund,'seller':o['amount']-refund}
    raise BusinessError('该操作待 A/C 接口对接')

class Handler(SimpleHTTPRequestHandler):
    def __init__(self,*a,**kw): super().__init__(*a,directory=str(ROOT/'static'),**kw)
    def reply(self,status,data):
        body=json.dumps(data,ensure_ascii=False).encode()
        self.send_response(status); self.send_header('Content-Type','application/json; charset=utf-8'); self.send_header('Cache-Control','no-store'); self.end_headers(); self.wfile.write(body)
    def user(self):
        token=self.headers.get('Authorization','').removeprefix('Bearer ')
        require(token in SESSIONS,'请先登录')
        return SESSIONS[token]
    def do_GET(self):
        if self.path!='/api/state': return super().do_GET()
        try:
            uid=self.user()
            with connect() as c:
                u=get(c,'users',uid); admin=u['role']=='admin'
                products=[dict(r) for r in c.execute('SELECT * FROM products WHERE state=\'ON_SALE\' OR seller_id=? OR ?',(uid,admin))]
                orders=[dict(r) for r in c.execute('SELECT * FROM orders WHERE buyer_id=? OR seller_id=? OR ?',(uid,uid,admin))]
                ids=[o['id'] for o in orders]
                disputes=[dict(r) for r in c.execute('SELECT * FROM disputes') if r['order_id'] in ids]
                reviews=[dict(r) for r in c.execute('SELECT * FROM reviews') if admin or any(p['id']==r['product_id'] and p['seller_id']==uid for p in products)]
                self.reply(200,{'user':u,'products':products,'orders':orders,'disputes':disputes,'reviews':reviews,'withdrawals':[dict(r) for r in c.execute('SELECT * FROM withdrawals WHERE user_id=?',(uid,))],'escrow':sum(o['escrow'] for o in orders) if admin else None})
        except BusinessError as e: self.reply(401,{'error':str(e)})
    def do_POST(self):
        try:
            size=int(self.headers.get('Content-Length',0)); require(0<size<=20000,'请求大小无效')
            d=json.loads(self.rfile.read(size))
            require(isinstance(d,dict),'请求必须是 JSON 对象')
            if self.path=='/api/login':
                require(d.get('password')=='demo123','演示密码错误')
                with connect() as c: u=get(c,'users',d.get('user_id'))
                token=secrets.token_urlsafe(32); SESSIONS[token]=u['id']; return self.reply(200,{'token':token})
            require(self.path.startswith('/api/'),'接口不存在')
            uid=self.user()
            with LOCK, connect() as c:
                c.execute('BEGIN IMMEDIATE')
                result=mutate(c,uid,self.path[5:],d)
            self.reply(200,result)
        except (BusinessError,ValueError,TypeError,KeyError) as e: self.reply(400,{'error':str(e)})
        except sqlite3.IntegrityError: self.reply(409,{'error':'重复操作或数据冲突，请刷新'})
        except Exception: self.reply(500,{'error':'服务异常，请查看服务端日志'})

if __name__=='__main__':
    initialize()
    print('B 模块本地演示：http://127.0.0.1:8000  密码 demo123；仅本地教学使用')
    ThreadingHTTPServer(('127.0.0.1',8000),Handler).serve_forever()
