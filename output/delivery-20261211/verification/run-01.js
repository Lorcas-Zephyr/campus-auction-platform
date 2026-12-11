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
await chapter('访客浏览与新账号');
await page.goto(base);await page.evaluate(()=>sessionStorage.clear());await page.reload();await page.getByRole('heading',{name:'好东西， 不用全都买新的。'}).waitFor();
ok(await page.locator('.card').count()===3,'访客浏览三件在售商品');
await page.getByRole('textbox',{name:'搜索商品'}).fill('台灯');await page.getByRole('button',{name:'搜索',exact:true}).click();ok(await page.locator('.card').count()===1,'商品关键词搜索');
await page.getByRole('textbox',{name:'搜索商品'}).fill('');await page.getByRole('combobox',{name:'交易方式'}).selectOption('AUCTION');await page.getByRole('button',{name:'搜索',exact:true}).click();ok(await page.locator('.card').count()===1,'竞拍类型筛选');
await page.getByRole('combobox',{name:'交易方式'}).selectOption('');await page.getByRole('button',{name:'搜索',exact:true}).click();await page.getByRole('button',{name:'图书',exact:true}).click();ok((await page.locator('#view').innerText()).includes('没有找到相关商品'),'分类空状态');await page.getByRole('button',{name:'全部好物',exact:true}).click();
await page.getByRole('button',{name:'登录 / 注册'}).click();await page.getByRole('button',{name:'创建学生账号'}).click();
await page.locator('#modal [name=login]').fill('demo_buyer_1211');await page.locator('#modal [name=displayName]').fill('演示新同学');await page.locator('#modal [name=password]').fill('CampusDemo!2026');await confirm();
await login('demo_buyer_1211');await nav('我的钱包');ok((await data('/api/wallet','demo_buyer_1211')).availableCents===0,'新注册账号余额为零');await snap('01-new-wallet');await pause(1500);
await detail('二手显示器');ok(await page.getByRole('button',{name:'去钱包充值'}).isVisible(),'余额不足提供充值入口');await page.getByRole('button',{name:'去钱包充值'}).click();await pause(700);
for(const value of ['0','10000.01','1.234','-5']){await page.locator('#rechargeAmount').fill(value);await page.getByRole('button',{name:'确认充值',exact:true}).click();await pause(200);ok((await page.locator('#rechargeError').innerText()).length>0,'非法充值金额 '+value);}
await page.getByRole('button',{name:'¥200',exact:true}).click();ok(await page.locator('#rechargeAmount').inputValue()==='200','快捷充值金额');
await page.locator('#rechargeAmount').fill('200.25');await page.getByRole('button',{name:'确认充值',exact:true}).click();await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('已充值'));await pause(1000);
ok((await data('/api/wallet','demo_buyer_1211')).availableCents===20025,'自定义充值200.25元');
await chapter('网络重试与充值账本');
let dropped=false;await page.route('**/api/wallet/recharges',async route=>{if(!dropped){dropped=true;await route.fetch();await route.abort('failed');}else await route.continue();});
await page.locator('#rechargeAmount').fill('100');await page.getByRole('button',{name:'确认充值',exact:true}).click();await page.waitForFunction(()=>document.querySelector('#rechargeError').textContent.includes('网络'));await pause(1000);await page.getByRole('button',{name:'确认充值',exact:true}).click();await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('已充值'));await page.unroute('**/api/wallet/recharges');await pause(1000);
const w=await data('/api/wallet','demo_buyer_1211'),entries=await data('/api/wallet/entries?limit=100','demo_buyer_1211');ok(w.availableCents===30025&&entries.items.filter(x=>x.businessType==='SIMULATED_RECHARGE').length===2,'充值响应丢失后同键重试只入账一次',{availableCents:w.availableCents,rechargeEntries:2});
await fresh();ok((await page.locator('.stats').innerText()).includes('300.25'),'刷新后充值余额保留');await snap('02-recharge');
await buy('二手显示器');ok((await data('/api/wallet','demo_buyer_1211')).escrowCents===25000,'新账号充值后成功购买并托管250元');await snap('03-new-order');await pause(1800);
const os=await data('/api/orders','demo_buyer_1211');ok(os.items.some(o=>o.status==='WAITING_PAYMENT'),'订单显示待确认付款');
await page.setViewportSize({width:390,height:844});await nav('我的钱包');await pause(1000);ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'手机钱包无横向溢出');await snap('04-mobile-wallet');await page.setViewportSize({width:1600,height:1000});
ok(errors.length===0,'本段无页面脚本错误');

await finish('01');return {passed:results.length};}catch(error){await finish('01',error);throw error;}
}