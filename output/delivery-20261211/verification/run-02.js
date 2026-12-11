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
await chapter('学生认证与商品发布');
await login('seller1');await page.getByRole('button',{name:'退出',exact:true}).click();await page.getByRole('button',{name:'登录 / 注册'}).click();await page.getByRole('button',{name:'创建学生账号'}).click();
await page.locator('#modal [name=login]').fill('demo_seller_1211');await page.locator('#modal [name=displayName]').fill('演示新卖家');await page.locator('#modal [name=password]').fill('CampusDemo!2026');await page.locator('#modal [name=role]').selectOption('SELLER');await confirm();await login('demo_seller_1211');
await nav('我的发布');await page.getByRole('button',{name:'＋ 发布闲置'}).click();await page.locator('#modal [name=title]').fill('课程演示台灯');await page.locator('#modal [name=description]').fill('功能演示商品，台灯正常使用，含清晰图片。');await page.locator('#modal [name=price]').fill('50');await page.locator('#modal [name=images]').setInputFiles('output/verification-20261211/product.png');await confirm();
await card('课程演示台灯').getByRole('button',{name:'提交审核'}).click();await pause(900);ok((await page.locator('#toast').innerText()).includes('学生证'),'未认证卖家提交商品被拒绝');await snap('05-unverified-seller');
await nav('学生认证');await page.getByRole('button',{name:'上传学生证'}).click();await page.locator('#modal [name=file]').setInputFiles('output/verification-20261211/student-card.png');await confirm();let s=await data('/api/state','demo_seller_1211');let v=s.verifications.find(x=>x.status==='PENDING');ok(!!v,'学生证图片上传并进入待审核');
let r=await api('/api/assets/'+v.asset_id+'/download',undefined,'buyer1');ok(r.status===403,'他人无法查看学生证');r=await api('/api/assets/'+v.asset_id+'/download');ok(r.status===403,'匿名无法查看学生证');
await login('admin');await nav('待办审核');await page.getByRole('button',{name:'处理认证'}).click();await page.locator('#modal [name=decision]').selectOption('REJECTED');await page.locator('#modal [name=reason]').fill('演示驳回：请重新上传清晰的模拟证件图片。');await confirm();
await login('demo_seller_1211');await nav('学生认证');ok((await page.locator('#view').innerText()).includes('已驳回'),'认证驳回显示理由');await page.getByRole('button',{name:'上传学生证'}).click();await page.locator('#modal [name=file]').setInputFiles('output/verification-20261211/student-card.png');await confirm();
await login('admin');await nav('待办审核');await page.getByRole('button',{name:'查看学生证'}).click();await page.locator('#modal img').waitFor();ok(await page.locator('#modal img').evaluate(x=>x.complete&&x.naturalWidth>0),'管理员可查看学生证');await closeDialog();await page.getByRole('button',{name:'处理认证'}).click();await page.locator('#modal [name=reason]').fill('模拟证件清晰，课程认证审核通过。');await confirm();
await login('demo_seller_1211');await nav('我的发布');await card('课程演示台灯').getByRole('button',{name:'提交审核'}).click();await pause(800);s=await data('/api/state','demo_seller_1211');let p=s.products.find(x=>x.title==='课程演示台灯');ok(p.status==='PENDING_REVIEW','认证通过后可提交商品审核');
await chapter('驳回重提与图片权限');
await login('admin');await nav('待办审核');await card('课程演示台灯').getByRole('button',{name:'审核商品'}).click();await page.locator('#modal [name=decision]').selectOption('REJECTED');await page.locator('#modal [name=reason]').fill('请补充取货地点。');await confirm();
await login('demo_seller_1211');await nav('我的发布');ok((await card('课程演示台灯').innerText()).includes('请补充取货地点'),'商品驳回理由可见');await card('课程演示台灯').getByRole('button',{name:'编辑',exact:true}).click();await page.locator('#modal [name=description]').fill('功能演示商品，台灯正常使用，可在学校图书馆门口取货。');await confirm();await card('课程演示台灯').getByRole('button',{name:'提交审核'}).click();await pause(700);
await login('admin');await nav('待办审核');await card('课程演示台灯').getByRole('button',{name:'审核商品'}).click();await page.locator('#modal [name=reason]').fill('信息已补全，审核通过。');await confirm();
const history=await data('/api/products/'+p.id+'/history','demo_seller_1211');ok(history.versions.length===2&&history.reviews.length===2,'商品修改保留两个版本和两次审核记录');
await page.getByRole('button',{name:'退出',exact:true}).click();await pause(600);await card('课程演示台灯').locator('img').waitFor();await page.waitForFunction(()=>[...document.querySelectorAll('article')].find(x=>x.textContent.includes('课程演示台灯'))?.querySelector('img')?.naturalWidth>0);ok(true,'审核通过的商品图片可供访客查看');await snap('06-approved-product');await pause(1600);
const asset=p.asset_ids[0];r=await api('/api/assets/'+asset+'/download');ok(r.status===200&&r.data.source==='LOCAL_TEST','公开商品图片获得临时签名链接');
ok(errors.length===0,'本段无页面脚本错误');

await finish('02');return {passed:results.length};}catch(error){await finish('02',error);throw error;}
}