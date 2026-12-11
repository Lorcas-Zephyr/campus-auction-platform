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
await chapter('违禁词样例与重复拦截记录');
await login('admin');await nav('内容管理');for(const term of ['考试答案','ABC']){await page.getByRole('button',{name:'添加或调整'}).click();await page.locator('#modal [name=term]').fill(term);await confirm();}
const cases=[['考试答案',true],['出售考试答案资料',true],['abc',true],['ＡＢＣ',true],['AbC',true],['违禁甲',true],['正常图书',false],['考 试答案',false],['A B C',false],['违禁乙',true],['出售学生证',true],['转让身份证',true],['二手药品',true]];
await login('seller1');const caseRows=[];let repeatProduct;
for(let i=0;i<cases.length;i++){const [title,blocked]=cases[i];const p=await saveProduct(title,1,'功能测试样例'+(i+1));await fresh();await nav('我的发布');const[resp]=await Promise.all([page.waitForResponse(r=>r.url().endsWith('/submit')),card(title).getByRole('button',{name:'提交审核'}).click()]);const result=(await resp.json()).data;ok(result.allowed===!blocked,'违禁词网页样例'+String(i+1).padStart(2,'0')+' '+title,{expected:blocked?'拦截':'待人工审核',actual:result.allowed?'待人工审核':'拦截',hits:result.hits});caseRows.push({title,expectedBlocked:blocked,allowed:result.allowed,hits:result.hits});await pause(400);if(title==='违禁甲')repeatProduct=p;}
await fresh();await nav('我的发布');const before=(await data('/api/admin/interceptions?word='+encodeURIComponent('违禁甲'),'admin')).items.length;const[resp]=await Promise.all([page.waitForResponse(r=>r.url().endsWith('/submit')),card('违禁甲').getByRole('button',{name:'提交审核'}).click()]);const second=(await resp.json()).data;ok(!second.allowed,'同一原文再次提交仍被拦截');const after=(await data('/api/admin/interceptions?word='+encodeURIComponent('违禁甲'),'admin')).items.length;ok(after===before+1,'新的逻辑提交新增一条拦截记录');await post('/api/products/'+repeatProduct.id+'/submit',{version:repeatProduct.version},'seller1',resp.request().headers()['idempotency-key']);ok((await data('/api/admin/interceptions?word='+encodeURIComponent('违禁甲'),'admin')).items.length===after,'相同网络请求重试不重复留痕');
await login('admin');await nav('内容管理');await page.locator('#logFilter [name=word]').fill('违禁甲');await page.getByRole('button',{name:'查询记录'}).click();await page.locator('#logResults table').waitFor();ok(await page.locator('#logResults tbody tr').count()===2,'管理页面同词命中显示两条');const[download]=await Promise.all([page.waitForEvent('download'),page.getByRole('button',{name:'导出表格'}).click()]);await download.saveAs('output/verification-20261211/interceptions.csv');ok(true,'网页成功导出CSV');await snap('18-interceptions');await pause(1600);
const csv=await page.request.get(base+'/api/admin/interceptions.csv?word='+encodeURIComponent('违禁甲'),{headers:{Authorization:'Bearer '+tokens.admin}});const csvText=await csv.text();ok(csvText.trim().split('\n').length===3,'导出标题加两行记录与页面一致');
await chapter('权限拒绝与签名链接过期');
await page.goto(companion);await page.getByRole('button',{name:'验证管理员不能充值'}).click();await page.waitForFunction(()=>document.querySelector('#output').textContent.includes('HTTP 403'));ok(true,'管理员充值接口被拒绝');await pause(1000);await page.getByRole('button',{name:'验证买家权限限制'}).click();await page.waitForFunction(()=>document.querySelector('#output').textContent.includes('HTTP 403'));ok(true,'买家不能查看管理员资金对账');await snap('19-permissions');
await login('admin');ok(await page.getByRole('button',{name:'我的钱包',exact:true}).count()===0,'管理员没有钱包交易入口');
const s=await data('/api/state','demo_seller_1211'),v=s.verifications.find(x=>x.asset_id);const signed=await data('/api/assets/'+v.asset_id+'/download','demo_seller_1211');const valid=await page.request.get(new URL(signed.url,base).href);ok(valid.status()===200,'本人学生证签名在有效期内可访问');
await page.goto(companion);await page.evaluate(({expiry})=>{document.querySelector('#output').textContent='已获取本人模拟学生证的60秒临时链接。有效期内返回200；实际等待到期后再次验证。到期时间：'+new Date(expiry).toLocaleTimeString('zh-CN');},{expiry:signed.expiresAt});
while(Date.now()<Date.parse(signed.expiresAt)+1200)await pause(Math.min(5000,Date.parse(signed.expiresAt)+1200-Date.now()));
const expired=await page.request.get(new URL(signed.url,base).href);ok(expired.status()===403,'实际等待签名链接到期后返回403');await page.evaluate(()=>document.querySelector('#output').textContent='临时链接实测：有效期内 HTTP 200；等待真实60秒后，同一链接 HTTP 403。学生证仍仅限本人和管理员签发链接。');await snap('20-signed-expired');await pause(1400);
const reconciliation=await data('/api/admin/reconciliation','admin');ok(reconciliation.ok,'最终全业务账本对账通过',reconciliation);await page.getByRole('button',{name:'刷新核验数据'}).click();await pause(1200);await snap('21-final-reconciliation');ok(errors.length===0,'本段无页面脚本错误');

await finish('06');return {passed:results.length};}catch(error){await finish('06',error);throw error;}
}