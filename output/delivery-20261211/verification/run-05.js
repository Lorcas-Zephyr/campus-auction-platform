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
await chapter('双方陈述与三种售后裁决');
const scenarios=[['全退示例','REFUND_BUYER',1000],['部分退款示例','PARTIAL_REFUND',400],['付卖家示例','PAY_SELLER',0]];
const orders=[];
for(const [title]of scenarios){const p=await publish(await saveProduct(title,10));const o=(await post('/api/fixed-orders',{productId:p.id},'buyer2')).order;await post('/api/orders/'+o.id+'/pay',{},'buyer2');await post('/api/orders/'+o.id+'/ship',{},'seller1');orders.push(o);}
await login('buyer2');for(const [title]of scenarios){await nav('我的订单');await card(title).getByRole('button',{name:'申请售后'}).click();await page.locator('#modal [name=note]').fill('课程模拟：收到物品存在描述差异，请管理员依据双方说明处理。');await confirm();}
let state=await data('/api/state','admin');const first=state.disputes.find(x=>x.order_id===orders[0].id);let r=await api('/api/disputes/'+first.id+'/resolve',{decision:'REFUND_BUYER',refundCents:0,reason:'权限和陈述前提验证'},'admin');ok(r.status===409&&r.code==='BOTH_STATEMENTS_REQUIRED','缺少卖家陈述时管理员不能裁决');
await login('seller1');for(const [title]of scenarios){await nav('我的订单');await card(title).getByRole('button',{name:'申请售后'}).click();await page.locator('#modal [name=note]').fill('课程模拟：认可由管理员依照描述差异进行裁决，资金按结果结清。');await confirm();}
await login('admin');await nav('售后与维权');
for(const [title,decision,refund]of scenarios){const s=await data('/api/state','admin'),d=s.disputes.find(x=>x.title===title);await card(title).getByRole('button',{name:'处理售后'}).click();await page.locator('#modal [name=decision]').selectOption(decision);await page.locator('#modal [name=refund]').fill(String(refund/100));await page.locator('#modal [name=reason]').fill('依据本次课程模拟中双方提交的陈述执行对应裁决。');await pause(1200);const[resp]=await Promise.all([page.waitForResponse(x=>x.url().endsWith('/resolve')),confirm()]);const outcome=(await resp.json()).data;ok(outcome.refundCents===refund&&outcome.sellerCents===1000-refund,title+'按10元订单正确分账',outcome);const before=await data('/api/admin/reconciliation','admin');await post('/api/disputes/'+d.id+'/resolve',{decision,refundCents:refund,reason:'依据本次课程模拟中双方提交的陈述执行对应裁决。'},'admin',resp.request().headers()['idempotency-key']);const after=await data('/api/admin/reconciliation','admin');ok(before.ledgerEntryCount===after.ledgerEntryCount,title+'重复裁决不重复记账');}
await snap('15-disputes');await pause(2000);ok((await data('/api/admin/escrow','admin')).totalCents===0,'三类售后裁决完成后平台托管清零');
await chapter('信用60可发布40被拒绝');
for(let i=1;i<=3;i++){const p=await post('/api/products',{title:'取消信用示例'+i,description:'课程模拟信用规则，卖家取消已付款未发货订单。',category:'其他',saleMode:'FIXED',priceCents:100,assetIds:[]},'seller2');await publish(p,'seller2');const o=(await post('/api/fixed-orders',{productId:p.id},'buyer1')).order;await post('/api/orders/'+o.id+'/pay',{},'buyer1');await login('seller2');await action('取消信用示例'+i,'取消订单');ok((await data('/api/auth/me','seller2')).user.creditScore===100-20*i,'卖家第'+i+'次取消信用扣20');
 if(i===2){const p60=await post('/api/products',{title:'信用60发布检查',description:'边界验证：信用恰好60仍可提交审核。',category:'其他',saleMode:'FIXED',priceCents:100,assetIds:[]},'seller2');const submitted=await post('/api/products/'+p60.id+'/submit',{version:p60.version},'seller2');ok(submitted.allowed,'信用恰好60仍能提交商品审核');await snap('16-credit60');}
}
await nav('我的发布');await page.getByRole('button',{name:'＋ 发布闲置'}).click();await page.locator('#modal [name=title]').fill('信用40发布检查');await page.locator('#modal [name=description]').fill('课程模拟：信用低于60的提交应当被拒绝。');await confirm();await card('信用40发布检查').getByRole('button',{name:'提交审核'}).click();await pause(900);ok((await page.locator('#toast').innerText()).includes('60'),'信用40发布被后端拒绝并显示提示');await snap('17-credit40');await pause(1500);
ok((await data('/api/admin/reconciliation','admin')).ok,'售后及信用全流程对账通过');ok(errors.length===0,'本段无页面脚本错误');

await finish('05');return {passed:results.length};}catch(error){await finish('05',error);throw error;}
}