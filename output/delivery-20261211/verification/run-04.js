async page => {
const base='http://127.0.0.1:3012', companion='http://127.0.0.1:3013';
const results=[],chapters=[],tokens={};const started=Date.now();let serial=0;
page.setDefaultTimeout(10000);const errors=[];page.on('pageerror',e=>errors.push(e.message));
const pause=(n=600)=>page.waitForTimeout(n);
function ok(condition,name,detail={}){if(!condition)throw Error('核验失败：'+name+' '+JSON.stringify(detail));results.push({name,status:'PASS',detail,time:new Date().toISOString()});}
async function chapter(title){chapters.push({title,seconds:(Date.now()-started)/1000});await pause(1200);}
async function api(path,body,who,key){
 if(who&&!tokens[who]){const r=await page.request.post(base+'/api/auth/login',{data:{login:who,password:'CampusDemo!2026'}});const j=await r.json();if(!r.ok())throw Error('登录失败 '+who);tokens[who]=j.data.token;}
 const r=await page.request.fetch(base+path,{method:body===undefined?'GET':'POST',headers:{...(who?{Authorization:'Bearer '+tokens[who]}:{}),...(body===undefined?{}:{'Idempotency-Key':key||'acceptance-'+Date.now()+'-'+serial++})},...(body===undefined?{}:{data:body})});
 const j=await r.json();return{status:r.status(),...j};
}
async function data(path,who){const r=await api(path,undefined,who);if(r.code!=='OK')throw Error(path+': '+r.message);return r.data;}
async function post(path,body,who,key){const r=await api(path,body,who,key);if(r.code!=='OK')throw Error(path+': '+r.message);return r.data;}
async function closeDialog(){if(await page.locator('#dialog').evaluate(x=>x.open))await page.keyboard.press('Escape');}
async function login(who){await page.goto(base);await page.locator('h1').waitFor();if(await page.getByRole('button',{name:'退出',exact:true}).count()){await page.getByRole('button',{name:'退出',exact:true}).click();await page.getByRole('button',{name:'登录 / 注册',exact:true}).waitFor();}await page.getByRole('button',{name:'登录 / 注册',exact:true}).click();await page.locator('#modal [name=login]').fill(who);await page.locator('#modal [name=password]').fill('CampusDemo!2026');await page.locator('#modal button[type=submit]').click();await page.locator('#dialog').waitFor({state:'hidden'});await pause();}
async function nav(name){await closeDialog();await page.getByRole('button',{name,exact:true}).click();await pause();}
async function confirm(){await page.locator('#modal button[type=submit]').click();await page.locator('#dialog').waitFor({state:'hidden'});await pause();}
function card(title){return page.locator('article').filter({has:page.getByRole('heading',{name:title,exact:true})});}
async function detail(title){await nav('逛逛集市');await card(title).getByRole('button',{name:'看看这件'}).click();await pause();}
async function buy(title){await detail(title);await page.getByRole('button',{name:'立即购买',exact:true}).click();await page.locator('#dialog').waitFor({state:'hidden'});await pause();}
async function action(title,name){await nav('我的订单');await card(title).getByRole('button',{name,exact:true}).click();await pause();await confirm();}
async function snap(name){await page.screenshot({path:'output/playwright/full-'+name+'.png',fullPage:false});}
async function fresh(){await page.reload();await page.locator('#view h1').waitFor();await pause();}
async function saveProduct(title,price=100,description='课程模拟闲置商品，验收时使用。',extra={}){return post('/api/products',{title,description,category:'日用品',saleMode:'FIXED',priceCents:price*100,assetIds:[],...extra},'seller1');}
async function publish(p,who='seller1'){await post('/api/products/'+p.id+'/submit',{version:p.version},who);await post('/api/products/'+p.id+'/review',{version:p.version,decision:'APPROVED',reason:'商品信息完整，课程模拟验收。'},'admin');return p;}
async function setClock(now){return post('/api/admin/clock',{now},'admin');}
async function finish(tag,error){await page.request.post(companion+'/evidence/browser-'+tag+'.json',{data:{date:'2026-12-11',environment:'isolated-local',judge:'LOCAL_TEST',results,chapters,elapsedSeconds:(Date.now()-started)/1000,pageErrors:errors,error:error?String(error.stack||error):null}});}

try {
await chapter('竞拍105拒绝与110冻结');
await page.goto(companion);await page.getByRole('button',{name:'设置 11:50',exact:true}).click();await page.waitForFunction(()=>document.querySelector('#output').textContent.includes('已设置'));await pause(1200);
await login('buyer1');await detail('竞拍机械键盘');await page.getByRole('button',{name:'参与竞拍'}).click();await page.locator('#modal [name=amount]').fill('105');await page.locator('#modal button[type=submit]').click();await page.waitForFunction(()=>document.querySelector('#modal .inline-error').textContent.includes('110'));ok((await data('/api/wallet','buyer1')).frozenCents===0,'105元被拒绝且冻结为零');await snap('07-bid-105');await pause(1800);
await page.locator('#modal [name=amount]').fill('110');const[response]=await Promise.all([page.waitForResponse(r=>r.url().endsWith('/bids')&&r.request().method()==='POST'),confirm()]);const accepted=(await response.json()).data;ok(accepted.committed&&!accepted.cloud.extended,'11:50出价110成功且不延时',{source:accepted.source,endsAt:accepted.cloud.ends_at});
let w=await data('/api/wallet','buyer1');ok(w.availableCents===19000&&w.frozenCents===11000,'110元完整冻结且可用190元');const replay=await post('/api/auctions/30000000-0000-4000-8000-000000000001/bids',{amountCents:11000},'buyer1',response.request().headers()['idempotency-key']);ok(replay.bidId===accepted.bidId&&(await data('/api/wallet','buyer1')).frozenCents===11000,'相同出价请求重放不重复冻结');await nav('我的钱包');await snap('08-bid-wallet');await pause(1600);
await chapter('最后五分钟延时与超价解冻');
await page.goto(companion);await page.getByRole('button',{name:'设置 11:56',exact:true}).click();await page.waitForFunction(()=>document.querySelector('#output').textContent.includes('已设置'));await pause(800);
await login('buyer2');await detail('竞拍机械键盘');await page.getByRole('button',{name:'参与竞拍'}).click();await page.locator('#modal [name=amount]').fill('120');const[r120]=await Promise.all([page.waitForResponse(r=>r.url().endsWith('/bids')),confirm()]);const d120=(await r120.json()).data;ok(d120.committed&&d120.cloud.extended&&new Date(d120.cloud.ends_at).getUTCHours()===4&&new Date(d120.cloud.ends_at).getUTCMinutes()===1,'11:56出价将12:00截止延长至12:01',{endsAt:d120.cloud.ends_at});ok((await data('/api/wallet','buyer1')).frozenCents===0,'被超价买家110元立即解冻');
await detail('竞拍机械键盘');await page.getByRole('button',{name:'参与竞拍'}).click();await page.locator('#modal [name=amount]').fill('130');await confirm();w=await data('/api/wallet','buyer2');ok(w.availableCents===17000&&w.frozenCents===13000,'同一买家加价后仅占用130元');await nav('我的竞拍');await snap('09-extended-auction');await pause(2000);
await page.goto(companion);await page.getByRole('button',{name:'验证卖家不能自买'}).click();await page.waitForFunction(()=>document.querySelector('#output').textContent.includes('HTTP 403'));ok(true,'卖家对自己商品出价返回403');await snap('10-self-bid-forbidden');await pause(1600);
await chapter('竞拍截止结算与订单交付');
await page.getByRole('button',{name:'设置 12:02',exact:true}).click();await page.waitForFunction(()=>document.querySelector('#output').textContent.includes('已设置'));await page.getByRole('button',{name:'执行维护与结算'}).click();await page.waitForFunction(()=>document.querySelector('#output').textContent.includes('维护成功'));await pause(1200);
let os=await data('/api/orders','buyer2');const order=os.items.find(x=>x.kind==='AUCTION');ok(order?.status==='PAID_ESCROW'&&order.amountCents===13000,'赢家冻结130元转入唯一竞拍订单托管');w=await data('/api/wallet','buyer2');ok(w.frozenCents===0&&w.escrowCents===13000,'竞拍结算后冻结清零托管130元');
const before=await data('/api/admin/reconciliation','admin');await post('/api/admin/maintenance',{},'admin');const after=await data('/api/admin/reconciliation','admin');ok(before.ledgerEntryCount===after.ledgerEntryCount,'重复竞拍结算不新增流水');
const late=await post('/api/auctions/30000000-0000-4000-8000-000000000001/bids',{amountCents:14000},'buyer1');ok(!late.committed&&late.cloud.code==='AUCTION_INACTIVE','已结束竞拍拒绝新报价');
await login('seller1');await action('竞拍机械键盘','确认发货');await login('buyer2');await action('竞拍机械键盘','确认收货');ok((await data('/api/wallet','seller1')).availableCents===23000,'竞拍收货后卖家收到130元');await snap('11-auction-completed');
ok((await data('/api/admin/reconciliation','admin')).ok,'竞拍完整流程对账通过');ok(errors.length===0,'本段无页面脚本错误');

await finish('04');return {passed:results.length};}catch(error){await finish('04',error);throw error;}
}