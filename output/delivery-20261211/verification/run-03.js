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
await chapter('超过30分钟自动退款与商品解锁');
await login('demo_buyer_1211');await nav('我的订单');const old=(await data('/api/orders','demo_buyer_1211')).items.find(o=>o.productId==='20000000-0000-4000-8000-000000000002');await pause(1400);
await page.goto(companion);await page.getByRole('button',{name:'时间前进 31 分钟'}).click();await page.waitForFunction(()=>document.querySelector('#output').textContent.includes('前进31'));await page.getByRole('button',{name:'执行维护与结算'}).click();await page.waitForFunction(()=>document.querySelector('#output').textContent.includes('维护成功'));await pause(1200);
await login('demo_buyer_1211');await nav('我的订单');const expired=await data('/api/fixed-orders/'+old.id,'demo_buyer_1211');const w=await data('/api/wallet','demo_buyer_1211');ok(expired.status==='EXPIRED_REFUNDED'&&w.availableCents===30025&&w.escrowCents===0,'未确认付款订单超时全额退款250元');ok(!(await data('/api/products/'+old.productId)).reserved,'超时商品解除锁定');ok((await data('/api/auth/me','demo_buyer_1211')).user.creditScore===80,'超时未付款信用扣20');await snap('12-expired-refunded');await pause(1800);
const rc1=await data('/api/admin/reconciliation','admin');await post('/api/admin/maintenance',{},'admin');const rc2=await data('/api/admin/reconciliation','admin');ok(rc1.ledgerEntryCount===rc2.ledgerEntryCount,'重复维护不新增退款流水');
await chapter('一口价付款发货收货和好评');
await login('buyer1');await buy('二手台灯');let os=await data('/api/orders','buyer1');const order=os.items.find(x=>x.productId==='20000000-0000-4000-8000-000000000001');ok((await data('/api/wallet','buyer1')).availableCents===20000&&(await data('/api/wallet','buyer1')).escrowCents===10000,'购买100元台灯后可用200托管100');await action('二手台灯','确认付款');ok((await data('/api/wallet','buyer1')).availableCents===20000,'确认付款不重复扣款');
let r=await api('/api/orders/'+order.id+'/ship',{},'buyer1');ok(r.status===403,'买家冒充卖家发货被拒绝');await login('seller1');await action('二手台灯','确认发货');ok(await card('二手台灯').getByRole('button',{name:'取消订单',exact:true}).count()===0,'已发货订单隐藏卖家取消入口');r=await api('/api/orders/'+order.id+'/cancel',{},'seller1');ok(r.status===409,'已发货订单后端拒绝取消');
await login('buyer1');await action('二手台灯','确认收货');await card('二手台灯').getByRole('button',{name:'评价这次交易'}).click();await page.locator('#modal [name=note]').fill('物品状态良好，取货顺利。');await confirm();ok((await data('/api/auth/me','seller1')).user.creditScore===101,'完成交易后好评只增加1信用');ok((await data('/api/wallet','seller1')).availableCents===33000,'固定订单收货后卖家增加100元');await snap('13-fixed-completed');await pause(1800);
await chapter('提现50元净到账49元');
await login('seller1');await nav('我的钱包');await page.getByRole('button',{name:'申请提现'}).click();await page.locator('#modal [name=gross]').fill('49.99');await page.locator('#modal button[type=submit]').click();await page.waitForFunction(()=>document.querySelector('#modal .inline-error').textContent.includes('50'));ok(true,'低于50元提现被拒绝');await page.locator('#modal [name=gross]').fill('50');ok((await page.locator('#feePreview').innerText()).includes('净到账 ¥49.00'),'50乘2%手续费1元净到账49元');await pause(1800);const[withdraw]=await Promise.all([page.waitForResponse(r=>r.url().endsWith('/api/withdrawals')),confirm()]);const wd=(await withdraw.json()).data;ok(wd.feeCents===100&&wd.netCents===4900,'提现实际结果手续费1元净额49元');await post('/api/withdrawals',{grossCents:5000},'seller1',withdraw.request().headers()['idempotency-key']);ok((await data('/api/wallet','seller1')).availableCents===28000,'提现重试只扣一次50元');await snap('14-withdrawal');await pause(1800);
ok((await data('/api/admin/reconciliation','admin')).ok,'一口价提现完整流程对账通过');ok(errors.length===0,'本段无页面脚本错误');

await finish('03');return {passed:results.length};}catch(error){await finish('03',error);throw error;}
}