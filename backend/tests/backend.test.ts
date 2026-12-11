import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { Pool, migrate, transaction, type Database } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { demoIds as ids, demoPassword, seedDemo } from '../src/seed.js';
import { actorFrom, authorizeFile, requirePublicationEligibility } from '../src/auth.js';
import { businessNow, type Config, type Context } from '../src/core.js';
import { FixedOrderService } from '../src/orders.js';
import { account, escrowHold, freeze, lockAccounts, reconcile, release, transfer, userAccounts, walletSnapshot } from '../src/wallet.js';

import { evaluateBid, AuctionService, configuredJudge } from '../src/auctions.js';
import { AssetService } from '../src/storage.js';
import { Readable } from 'node:stream';
process.env.ASSET_STORAGE='LOCAL_TEST';
const localJudge={source:'LOCAL_TEST',judge:async (p:any)=>evaluateBid(p)};
const config: Config={paymentMode:'ESCROW_CONFIRM',enableDemoClock:true,internalJobToken:'test-service-token-at-least-24-characters',corsOrigin:'http://localhost:5173'};
let adminPool: Database, pool: Database, app: FastifyInstance, schema: string;
const tokens=new Map<string,string>();
before(() => { adminPool=new Pool({connectionString:process.env.TEST_DATABASE_URL,max:2}); });
after(async () => { await adminPool.end(); });
beforeEach(async () => {
  schema=`test_${randomUUID().replaceAll('-','')}`;
  await adminPool.query(`CREATE SCHEMA ${schema}`);
  pool=new Pool({connectionString:process.env.TEST_DATABASE_URL,max:12,options:`-c search_path=${schema}`,statement_timeout:7000});
  await migrate(pool);
  await seedDemo(pool,true);
  app=await buildApp(pool,config,false,localJudge);
  tokens.clear();
  for (const id of [ids.buyer,ids.buyer2,ids.seller,ids.seller2,ids.admin]) {
    const token=randomBytes(32).toString('base64url');
    tokens.set(id,token);
    await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,clock_timestamp()+interval '12 hours')", [createHash('sha256').update(token).digest('hex'),id]);
  }
});
afterEach(async () => {
  try { assert.equal((await reconcile(pool)).ok,true,'每个用例结束后，账户、冻结与订单托管必须全部对账一致'); }
  finally { await app?.close();await pool?.end();await adminPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
});
async function req(method: 'GET'|'POST',url: string,as?: string,payload?: unknown,key: string=randomUUID()) {
  const options: InjectOptions={method,url,headers:{'idempotency-key':key,...(as?{authorization:`Bearer ${tokens.get(as)}`}:{})}};
  if (payload!==undefined) options.payload=payload as object;
  const result=await app.inject(options);
  return {status:result.statusCode,body:result.json(),headers:result.headers};
}
async function create(as=ids.buyer,productId=ids.fixedProduct,key: string=randomUUID()) {
  return req('POST','/api/fixed-orders',as,{productId},key);
}
async function order() {
  const result=await create();assert.equal(result.status,201);return result.body.data.order.id as string;
}
async function action(id: string,event: string,as=ids.buyer,key: string=randomUUID()) {
  return req('POST',`/api/fixed-orders/${id}/${event}`,as,{},key);
}
async function wallet(id=ids.buyer) { return (await req('GET','/api/wallet',id)).body.data; }
async function advance(minutes: number) { await pool.query('UPDATE business_clock SET offset_ms=offset_ms+$1 WHERE id=1', [minutes*60000]); }
async function ctx(id: string): Promise<Context> { return {actor:actorFrom((await pool.query('SELECT * FROM users WHERE id=$1',[id])).rows[0]),requestId:randomUUID()}; }
async function count(table: string) { return Number((await pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count); }
async function runJob(token=config.internalJobToken) {
  const result=await app.inject({method:'POST',url:'/internal/jobs/expire-fixed-orders',headers:{'x-internal-token':token},payload:{triggerId:'daily-demo'}});
  return {status:result.statusCode,body:result.json()};
}
async function hold(holdId: string,amountCents=11000,userId=ids.buyer) {
  await transaction(pool,async tx => freeze(tx,{holdId,auctionId:ids.auction,userId,amountCents,now:await businessNow(tx)}));
}

test('SDK拒绝请求时不记录签名头或传播请求配置',async()=>{
 const {createRequire}=await import('node:module');
 // The SDK uses axios's CommonJS export, which has separate defaults from ESM.
 const {default:axios,AxiosError}=createRequire(import.meta.url)('axios') as typeof import('axios');
 const {functionGraphInvoker}=await import('../src/functiongraph.js');
 const originalAdapter=axios.defaults.adapter;
 const originals={ak:process.env.HUAWEICLOUD_ACCESS_KEY,sk:process.env.HUAWEICLOUD_SECRET_KEY,project:process.env.HUAWEICLOUD_PROJECT_ID};
 const originalWrite=process.stdout.write;
 let output='',calls=0;
 try{
  process.env.HUAWEICLOUD_ACCESS_KEY='fixture-access-key-never-real';
  process.env.HUAWEICLOUD_SECRET_KEY='fixture-secret-key-never-real';
  process.env.HUAWEICLOUD_PROJECT_ID='0123456789abcdef0123456789abcdef';
  axios.defaults.adapter=async request=>{
   calls++;
   assert.equal(request.headers.get('X-CFF-Request-Version'),'v1','请求应使用含status/result的v1响应格式');
   throw new AxiosError('refused','ERR_BAD_REQUEST',request,undefined,{data:{error_code:'FSS.0403'},status:403,statusText:'Forbidden',headers:{},config:request});
  };
  process.stdout.write=((chunk:any)=>{output+=String(chunk);return true;}) as typeof process.stdout.write;
  await assert.rejects(functionGraphInvoker()('urn:fss:cn-north-4:0123456789abcdef0123456789abcdef:function:default:fixture:latest',{}),(error:any)=>{
   assert.equal(error.code,'CLOUD_UNAVAILABLE');assert.equal(error.config,undefined);return true;
  });
 }finally{
  process.stdout.write=originalWrite;axios.defaults.adapter=originalAdapter;
  for(const [key,value] of [['HUAWEICLOUD_ACCESS_KEY',originals.ak],['HUAWEICLOUD_SECRET_KEY',originals.sk],['HUAWEICLOUD_PROJECT_ID',originals.project]]){
   if(value===undefined)delete process.env[key!];else process.env[key!]=value;
  }
 }
 assert.equal(calls,1);assert.equal(output,'');
});

test('IAM云函数判定解包、失败与错误快照均不产生额外资金变动',async()=>{
 const oldUrn=process.env.FUNCTIONGRAPH_BID_URN,oldMode=process.env.BID_JUDGE_MODE;
 process.env.BID_JUDGE_MODE='FUNCTIONGRAPH';
 process.env.FUNCTIONGRAPH_BID_URN='urn:fss:cn-north-4:0123456789abcdef0123456789abcdef:function:default:test:latest';
 try{
  const failing=new AuctionService(pool,configuredJudge(async()=>({status:500,result:'{}'})));
  await assert.rejects(failing.bid(await ctx(ids.buyer),randomUUID(),ids.auction,11000),{code:'CLOUD_UNAVAILABLE'});
  assert.equal((await wallet()).availableCents,30000);assert.equal(await count('bids'),0);
  const wrong=new AuctionService(pool,configuredJudge(async()=>({status:200,result:JSON.stringify({accepted:true,version:999})})));
  await assert.rejects(wrong.bid(await ctx(ids.buyer),randomUUID(),ids.auction,11000),{code:'CLOUD_RESPONSE'});
  assert.equal(await count('bids'),0);
  let calls=0;
  const cloud=new AuctionService(pool,configuredJudge(async(urn,payload)=>{
   assert.equal(urn,process.env.FUNCTIONGRAPH_BID_URN);calls++;
   return{status:200,result:JSON.stringify(evaluateBid(payload as any))};
  }));
  const key=randomUUID();await cloud.bid(await ctx(ids.buyer),key,ids.auction,11000);
  await cloud.bid(await ctx(ids.buyer),key,ids.auction,11000);
  assert.equal(calls,1);assert.equal((await wallet()).availableCents,19000);
  assert.equal((await pool.query('SELECT source FROM cloud_decisions')).rows[0].source,'FUNCTIONGRAPH');
 }finally{
  if(oldUrn===undefined)delete process.env.FUNCTIONGRAPH_BID_URN;else process.env.FUNCTIONGRAPH_BID_URN=oldUrn;
  if(oldMode===undefined)delete process.env.BID_JUDGE_MODE;else process.env.BID_JUDGE_MODE=oldMode;
 }
});

test('IAM云函数错误、过大和非JSON响应均拒绝提交',async()=>{
 const {parseFunctionResult}=await import('../src/functiongraph.js');
 for(const value of [undefined,'x',' '.repeat(65537),JSON.stringify({statusCode:403,body:'{}'})])assert.throws(()=>parseFunctionResult(value));
 assert.deepEqual(parseFunctionResult(JSON.stringify({statusCode:200,body:'{"accepted":true}'})),{accepted:true});
});

test('迁移与种子可重复执行，初始化资金均有流水，管理员无钱包',async () => {
  await migrate(pool);
  const result=await seedDemo(pool,true);
  assert.equal(result.created,false);assert.equal(await count('users'),5);assert.equal(await count('ledger_entries'),4);
  assert.equal(await count('auctions'),1);assert.equal(await count('prohibited_terms'),5);
  assert.equal((await pool.query("SELECT 1 FROM wallet_accounts WHERE owner_id=$1",[ids.admin])).rowCount,0);
  assert.equal((await reconcile(pool)).totalBalanceCents,'1000000');
});
test('种子须显式启用，不能用脚本覆盖既有用户资金',async () => {
  await assert.rejects(seedDemo(pool),/ALLOW_DEMO_SEED/);
  assert.equal((await wallet()).availableCents,30000);
});
test('登录使用密码哈希和服务端会话，退出后令牌失效',async () => {
  const result=await req('POST','/api/auth/login',undefined,{login:'buyer1',password:demoPassword});
  assert.equal(result.status,200);const {token,user}=result.body.data;
  assert.equal(user.role,'BUYER');assert.equal('passwordHash' in user,false);
  assert.equal((await pool.query('SELECT token_hash FROM sessions WHERE token_hash=$1',[token])).rowCount,0);
  tokens.set(ids.buyer,token);
  assert.equal((await req('GET','/api/auth/me',ids.buyer)).status,200);
  assert.equal((await req('POST','/api/auth/logout',ids.buyer)).status,200);
  assert.equal((await req('GET','/api/auth/me',ids.buyer)).status,401);
  assert.equal((await req('POST','/api/auth/login',undefined,{login:'buyer1',password:'incorrect!'})).status,401);
});
test('注册新学生为零余额，拒绝创建管理员和注入余额字段',async () => {
  const input={login:'newstudent',password:'Password!123',displayName:'新同学',role:'BUYER'};
  const first=await req('POST','/api/auth/register',undefined,input,'register-once');
  assert.equal(first.status,201);
  const retry=await req('POST','/api/auth/register',undefined,input,'register-once');
  assert.deepEqual(retry.body.data,first.body.data);
  const accounts=(await pool.query('SELECT balance_cents FROM wallet_accounts WHERE owner_id=$1',[first.body.data.user.id])).rows;
  assert.equal(accounts.length,2);assert.ok(accounts.every(row => row.balance_cents==='0'));
  assert.equal((await req('POST','/api/auth/register',undefined,{...input,role:'ADMIN'})).status,422);
  assert.equal((await req('POST','/api/auth/register',undefined,{...input,balanceCents:999999})).status,422);
});
test('新注册买家可模拟充值、查看流水并购买商品',async () => {
  const input={login:'recharge-buyer',password:'Password!123',displayName:'新买家',role:'BUYER'};
  const registration=await req('POST','/api/auth/register',undefined,input);
  const id=registration.body.data.user.id;
  const session=await req('POST','/api/auth/login',undefined,{login:input.login,password:input.password});
  tokens.set(id,session.body.data.token);
  assert.equal((await wallet(id)).availableCents,0);
  const result=await req('POST','/api/wallet/recharges',id,{amountCents:20050});
  assert.equal(result.status,201);assert.equal(result.body.data.simulation,true);
  assert.deepEqual(result.body.data.wallet,{availableCents:20050,frozenCents:0,escrowCents:0});
  const entries=(await req('GET','/api/wallet/entries',id)).body.data.items;
  assert.equal(entries.length,1);assert.equal(entries[0].businessType,'SIMULATED_RECHARGE');
  assert.equal(entries[0].amountCents,20050);
  assert.equal((await create(id)).status,201);
  assert.deepEqual(await wallet(id),{availableCents:10050,frozenCents:0,escrowCents:10000});
  assert.equal((await reconcile(pool)).totalOpeningCents,'1020050');
});
test('充值并发重试只入账一次，金额改变时同键返回冲突',async () => {
  const responses=await Promise.all(Array.from({length:8},()=>req('POST','/api/wallet/recharges',ids.buyer,{amountCents:10000},'recharge-once')));
  assert.ok(responses.every(r=>r.status===201));
  for(const response of responses)assert.deepEqual(response.body.data,responses[0]!.body.data);
  assert.equal((await wallet()).availableCents,40000);
  assert.equal(await count('ledger_entries'),5);
  assert.equal((await req('POST','/api/wallet/recharges',ids.buyer,{amountCents:20000},'recharge-once')).status,409);
  assert.equal(await count('wallet_accounts'),10);
});
test('买卖家独立充值，同键互不影响，多笔并发充值不丢余额',async () => {
  assert.equal((await req('POST','/api/wallet/recharges',ids.seller,{amountCents:100},'shared')).status,201);
  const results=await Promise.all([100,10000,20000,50000,1000000].map((amountCents,i)=>req('POST','/api/wallet/recharges',ids.buyer,{amountCents},i===0?'shared':`recharge-${i}`)));
  assert.ok(results.every(r=>r.status===201));
  assert.equal((await wallet()).availableCents,1110100);
  assert.equal((await wallet(ids.seller)).availableCents,10100);
  assert.equal(await count('ledger_entries'),10);
});
test('充值后可参与竞拍并正常冻结余额',async () => {
  await req('POST','/api/wallet/recharges',ids.buyer,{amountCents:10000});
  const result=await req('POST',`/api/auctions/${ids.auction}/bids`,ids.buyer,{amountCents:35000});
  assert.equal(result.status,200);assert.equal(result.body.data.committed,true);
  assert.deepEqual(await wallet(),{availableCents:5000,frozenCents:35000,escrowCents:0});
});
test('模拟充值拒绝非法金额、他人账户字段及缺失幂等键',async () => {
  for(const amountCents of [0,-100,99,1000001,NaN,1.5,'10000',null])
    assert.equal((await req('POST','/api/wallet/recharges',ids.buyer,{amountCents})).status,422);
  assert.equal((await req('POST','/api/wallet/recharges',ids.buyer,{amountCents:10000,userId:ids.buyer2})).status,422);
  assert.equal((await req('POST','/api/wallet/recharges',ids.buyer,{})).status,422);
  assert.equal((await req('POST','/api/wallet/recharges',ids.buyer,{amountCents:10000},'')).status,400);
  assert.equal((await wallet()).availableCents,30000);assert.equal(await count('ledger_entries'),4);
});
test('未登录、管理员和停用账号不能充值',async () => {
  assert.equal((await req('POST','/api/wallet/recharges',undefined,{amountCents:10000})).status,401);
  assert.equal((await req('POST','/api/wallet/recharges',ids.admin,{amountCents:10000})).status,403);
  await pool.query("UPDATE users SET status='DISABLED' WHERE id=$1",[ids.buyer]);
  assert.equal((await req('POST','/api/wallet/recharges',ids.buyer,{amountCents:10000})).status,401);
  assert.equal(await count('ledger_entries'),4);
});
test('钱包到达余额上限时充值完整回滚，不新增发行资金',async () => {
  await transaction(pool,async tx=>{
    const source=randomUUID(),amount=9_000_000_000_000-30000;
    await tx.query("INSERT INTO wallet_accounts(id,owner_type,owner_id,account_type,opening_cents,balance_cents) VALUES($1,'SYSTEM','limit-fixture','SYSTEM_ISSUANCE',$2,$2)",[source,amount]);
    const user=await userAccounts(tx,ids.buyer);
    await transfer(tx,{eventId:'limit-fixture',debit:source,credit:user.available,amountCents:amount,businessType:'FIXTURE',businessId:ids.buyer,now:await businessNow(tx)});
  });
  const before=await reconcile(pool),accounts=await count('wallet_accounts');
  assert.equal((await req('POST','/api/wallet/recharges',ids.buyer,{amountCents:10000})).body.code,'WALLET_LIMIT');
  assert.equal(await count('wallet_accounts'),accounts);
  assert.deepEqual(await reconcile(pool),before);
});
test('未登录、过期令牌和停用账号均被拒绝',async () => {
  assert.equal((await req('GET','/api/wallet')).status,401);
  await pool.query("UPDATE sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE user_id=$1",[ids.buyer]);
  assert.equal((await req('GET','/api/wallet',ids.buyer)).status,401);
  await pool.query("UPDATE users SET status='DISABLED' WHERE id=$1",[ids.buyer2]);
  assert.equal((await req('GET','/api/wallet',ids.buyer2)).status,401);
});
test('管理员不能买卖或直接改余额，学生不能读取平台暂存',async () => {
  for (const id of [ids.admin,ids.seller]) assert.equal((await create(id)).status,403);
  assert.equal((await req('GET','/api/wallet',ids.admin)).status,403);
  assert.equal((await req('GET','/api/admin/escrow',ids.buyer)).status,403);
  assert.equal((await req('POST','/api/admin/wallet/balance',ids.admin,{balanceCents:100})).status,404);
  assert.equal(await count('trade_orders'),0);
});
test('请求校验拒绝金额和归属字段注入、非法 ID、无幂等键',async () => {
  assert.equal((await req('POST','/api/fixed-orders',ids.buyer,{productId:ids.fixedProduct,amountCents:1})).status,422);
  assert.equal((await req('POST','/api/fixed-orders',ids.buyer,{productId:'invalid'})).status,422);
  assert.equal((await req('POST','/api/fixed-orders',ids.buyer,{productId:ids.fixedProduct},'')).status,400);
  assert.equal((await req('GET','/api/wallet/entries?limit=101',ids.buyer)).status,422);
  const result=await req('GET','/does-not-exist');
  assert.equal(result.status,404);assert.equal(result.headers['x-request-id'],result.body.requestId);
});
test('下单立即托管100元，锁定商品，统一错误和请求ID可追踪',async () => {
  const result=await create();assert.equal(result.status,201);
  assert.equal(result.body.data.order.status,'WAITING_PAYMENT');assert.equal(result.body.data.order.amountCents,10000);
  assert.deepEqual(await wallet(),{availableCents:20000,frozenCents:0,escrowCents:10000});
  assert.equal((await req('GET',`/api/products/${ids.fixedProduct}`)).body.data.reserved,true);
  assert.equal(result.headers['x-request-id'],result.body.requestId);
  const escrow=await req('GET','/api/admin/escrow',ids.admin);assert.equal(escrow.body.data.totalCents,10000);
});
test('相同幂等键返回原订单，不同键购买同商品不能重复扣款',async () => {
  const a=await create(ids.buyer,ids.fixedProduct,'same-order');
  const b=await create(ids.buyer,ids.fixedProduct,'same-order');assert.deepEqual(a.body.data,b.body.data);
  assert.equal((await create()).status,409);assert.equal(await count('trade_orders'),1);assert.equal(await count('ledger_entries'),5);
});
test('同一幂等键不同请求发生冲突，不同用户可独立使用相同键',async () => {
  assert.equal((await create(ids.buyer,ids.fixedProduct,'same')).status,201);
  assert.equal((await create(ids.buyer,ids.fixedProduct2,'same')).body.code,'IDEMPOTENCY_CONFLICT');
  assert.equal((await create(ids.buyer2,ids.fixedProduct2,'same')).status,201);
});
test('两个买家并发抢同件商品，只有一单有效且只扣一次',async () => {
  const result=await Promise.all([create(ids.buyer),create(ids.buyer2)]);
  assert.deepEqual(result.map(r => r.status).sort(),[201,409]);
  assert.equal(await count('trade_orders'),1);assert.equal(await count('ledger_entries'),5);
});
test('八个并发重复请求仅创建一笔订单和一笔托管流水',async () => {
  const results=await Promise.all(Array.from({length:8},() => create(ids.buyer,ids.fixedProduct,'concurrent-key')));
  assert.ok(results.every(r => r.status===201));assert.equal(new Set(results.map(r => r.body.data.order.id)).size,1);
  assert.equal(await count('trade_orders'),1);assert.equal(await count('ledger_entries'),5);
});
test('同一钱包并发购买不同商品时不能透支',async () => {
  const results=await Promise.all([create(),create(ids.buyer,ids.fixedProduct2)]);
  assert.deepEqual(results.map(r => r.status).sort(),[201,422]);
  assert.equal(await count('trade_orders'),1);assert.ok((await wallet()).availableCents>=0);
});
test('余额不足时订单、账户和流水全部回滚',async () => {
  await hold('hold-block',25000);
  const before=await wallet();const entries=await count('ledger_entries');
  const result=await create();assert.equal(result.body.code,'INSUFFICIENT_FUNDS');
  assert.deepEqual(await wallet(),before);assert.equal(await count('trade_orders'),0);assert.equal(await count('ledger_entries'),entries);
});
test('卖家自买、未审核商品和非一口价商品都被拒绝',async () => {
  await pool.query('UPDATE products SET seller_id=$1 WHERE id=$2',[ids.buyer,ids.fixedProduct]);
  assert.equal((await create()).body.code,'SELF_PURCHASE');
  await pool.query("UPDATE products SET status='REJECTED' WHERE id=$1",[ids.fixedProduct2]);
  assert.equal((await create(ids.buyer,ids.fixedProduct2)).body.code,'PRODUCT_UNAVAILABLE');
  assert.equal((await create(ids.buyer,ids.auctionProduct)).body.code,'PRODUCT_UNAVAILABLE');
});
test('30分钟边界：到期前1毫秒不退款，恰好到期退款且只扣一次信用',async () => {
  let now=new Date('2026-11-27T04:00:00.000Z');
  const service=new FixedOrderService(pool,config,async () => now);
  const result=await service.create(await ctx(ids.buyer),'exact-boundary',ids.fixedProduct);
  now=new Date('2026-11-27T04:29:59.999Z');assert.equal(await service.expireOne(result.order.id),false);
  now=new Date('2026-11-27T04:30:00.000Z');assert.equal(await service.expireOne(result.order.id),true);
  assert.equal(await service.expireOne(result.order.id),false);assert.equal(await count('credit_events'),1);
  assert.deepEqual(await wallet(),{availableCents:30000,frozenCents:0,escrowCents:0});
});
test('每日任务和手动重复清理只退款一次，商品可重新购买',async () => {
  const id=await order();await advance(31);
  assert.equal((await runJob()).body.data.processed,1);assert.equal((await runJob()).body.data.processed,0);
  assert.equal((await req('GET',`/api/fixed-orders/${id}`,ids.buyer)).body.data.status,'EXPIRED_REFUNDED');
  assert.equal((await req('GET','/api/auth/me',ids.buyer)).body.data.user.creditScore,80);
  assert.equal(await count('credit_events'),1);assert.equal(await count('ledger_entries'),6);
  assert.equal((await create(ids.buyer2)).status,201);
});
test('读取到期订单自动补偿退款，未经授权的人不能触发该订单操作',async () => {
  const id=await order();await advance(31);
  assert.equal((await req('GET',`/api/fixed-orders/${id}`,ids.buyer2)).status,403);
  assert.equal((await wallet()).escrowCents,10000);
  assert.equal((await req('GET',`/api/fixed-orders/${id}`,ids.buyer)).body.data.status,'EXPIRED_REFUNDED');
  assert.equal((await wallet()).availableCents,30000);
});
test('过期后的付款请求返回409，但退款必须持久化而非被异常回滚',async () => {
  const id=await order();await advance(31);
  assert.equal((await action(id,'pay',ids.buyer,'late-pay')).body.code,'ORDER_EXPIRED');
  assert.deepEqual(await wallet(),{availableCents:30000,frozenCents:0,escrowCents:0});
  assert.equal((await action(id,'pay',ids.buyer,'late-pay')).body.code,'ORDER_EXPIRED');
  assert.equal(await count('credit_events'),1);
});
test('付款确认不重复扣款，已付款订单不受30分钟清理影响',async () => {
  const id=await order();assert.equal((await action(id,'pay')).status,200);
  await advance(31);assert.equal((await runJob()).body.data.processed,0);
  assert.equal((await wallet()).escrowCents,10000);assert.equal(await count('ledger_entries'),5);
});
test('完整收货结算与重复请求：托管款一次性进入卖家账户',async () => {
  const id=await order();assert.equal((await action(id,'receive')).status,409);
  assert.equal((await action(id,'pay',ids.buyer2)).status,403);
  assert.equal((await action(id,'ship',ids.seller)).status,409);
  await action(id,'pay');assert.equal((await action(id,'ship',ids.seller2)).status,403);
  assert.equal((await action(id,'ship',ids.seller,'ship-key')).status,200);
  assert.equal((await action(id,'ship',ids.seller,'ship-key')).status,200);
  assert.equal((await action(id,'receive',ids.buyer,'receive-key')).body.data.order.status,'COMPLETED');
  assert.equal((await action(id,'receive',ids.buyer,'receive-key')).status,200);
  assert.equal((await action(id,'receive')).status,409);
  assert.equal((await wallet(ids.seller)).availableCents,20000);assert.equal((await wallet()).escrowCents,0);
  assert.equal((await req('GET',`/api/products/${ids.fixedProduct}`)).body.data.status,'ENDED');
  assert.equal(await count('ledger_entries'),6);
});
test('收货与超时任务并发执行，不影响已发货订单结算',async () => {
  const id=await order();await action(id,'pay');await action(id,'ship',ids.seller);await advance(31);
  const results=await Promise.all([action(id,'receive'),runJob(),runJob()]);
  assert.equal(results[0]!.status,200);assert.equal((await wallet(ids.seller)).availableCents,20000);
  assert.equal(await count('credit_events'),0);
});
test('卖家取消退款、信用扣分与商品释放原子提交；重复取消不再扣分',async () => {
  const id=await order();await action(id,'pay');
  assert.equal((await action(id,'cancel',ids.seller,'cancel-key')).status,200);
  assert.equal((await action(id,'cancel',ids.seller,'cancel-key')).status,200);
  assert.equal((await req('GET','/api/auth/me',ids.seller)).body.data.user.creditScore,80);
  assert.equal((await wallet()).availableCents,30000);assert.equal(await count('credit_events'),1);
  assert.equal((await create(ids.buyer2)).status,201);
});
test('已发货订单不能由卖家取消，买家不能冒充卖家取消',async () => {
  const id=await order();await action(id,'pay');assert.equal((await action(id,'cancel')).status,403);
  await action(id,'ship',ids.seller);assert.equal((await action(id,'cancel',ids.seller)).status,409);
  assert.equal((await wallet()).escrowCents,10000);
});
test('立即付款模式创建已付款托管单，不启动未付款超时规则',async () => {
  await app.close();app=await buildApp(pool,{...config,paymentMode:'IMMEDIATE_PAYMENT'});
  const result=await create();assert.equal(result.body.data.order.status,'PAID_ESCROW');assert.equal(result.body.data.order.expiresAt,null);
  await advance(31);assert.equal((await runJob()).body.data.processed,0);
});
test('模拟时间只能由管理员调整，且不能在禁用环境启用',async () => {
  const payload={now:new Date(Date.now()+31*60000).toISOString()};
  assert.equal((await req('POST','/api/admin/clock',ids.buyer,payload)).status,403);
  assert.equal((await req('POST','/api/admin/clock',ids.admin,payload,'clock-once')).status,200);
  const retry=await req('POST','/api/admin/clock',ids.admin,payload,'clock-once');assert.equal(retry.status,200);
  assert.equal((await pool.query("SELECT 1 FROM audit_logs WHERE action='CLOCK_CHANGED'")).rowCount,1);
  await app.close();app=await buildApp(pool,{...config,enableDemoClock:false});
  assert.equal((await req('POST','/api/admin/clock',ids.admin,payload)).body.code,'DEMO_CLOCK_DISABLED');
});
test('内部清理端点拒绝普通登录令牌、错误凭证和空配置',async () => {
  assert.equal((await runJob('wrong-token')).status,401);
  assert.equal((await req('POST','/internal/jobs/expire-fixed-orders',ids.admin,{triggerId:'x'})).status,401);
  await app.close();app=await buildApp(pool,{...config,internalJobToken:''});assert.equal((await runJob()).status,401);
});
test('账本事件重试不重复转账，事件号被不同参数复用时冲突',async () => {
  let first='';
  for (let i=0;i<2;i++) await transaction(pool,async tx => {
    const a=await userAccounts(tx,ids.buyer), b=await userAccounts(tx,ids.seller);
    const result=await transfer(tx,{eventId:'internal-transfer',debit:a.available,credit:b.available,amountCents:1,businessType:'TEST',businessId:'x',now:new Date()});
    if (i===0) first=result;else assert.equal(result,first);
  });
  await assert.rejects(transaction(pool,async tx => {
    const a=await userAccounts(tx,ids.buyer),b=await userAccounts(tx,ids.seller);
    await transfer(tx,{eventId:'internal-transfer',debit:a.available,credit:b.available,amountCents:2,businessType:'TEST',businessId:'x',now:new Date()});
  }),/账务事件号/);
  assert.equal((await wallet()).availableCents,29999);assert.equal(await count('ledger_entries'),5);
});
test('数据库拒绝直接修改余额、修改删除流水和伪造非零开户余额',async () => {
  await assert.rejects(pool.query('UPDATE wallet_accounts SET balance_cents=999 WHERE owner_id=$1',[ids.buyer]),/ledger/);
  await assert.rejects(pool.query('UPDATE ledger_entries SET amount_cents=1'),/immutable/);
  await assert.rejects(pool.query('DELETE FROM ledger_entries'),/immutable/);
  await assert.rejects(pool.query('INSERT INTO wallet_accounts(id,owner_type,owner_id,account_type,opening_cents,balance_cents) VALUES($1,\'USER\',$2,\'AVAILABLE\',1,1)',[randomUUID(),randomUUID()]));
});
test('下游失败会回滚已经插入的流水和物化余额',async () => {
  await assert.rejects(transaction(pool,async tx => {
    const a=await userAccounts(tx,ids.buyer),b=await userAccounts(tx,ids.seller);
    await transfer(tx,{eventId:'rollback',debit:a.available,credit:b.available,amountCents:10000,businessType:'TEST',businessId:'x',now:new Date()});
    throw new Error('模拟后续业务写入失败');
  }),/模拟后续业务/);
  assert.equal((await wallet()).availableCents,30000);assert.equal(await count('ledger_entries'),4);
});
test('一口价已托管的资金不能再次用于竞拍冻结',async () => {
  await create(ids.buyer,ids.fixedProduct2);
  await assert.rejects(hold('double-spend',11000),/insufficient funds/);
  assert.deepEqual(await wallet(),{availableCents:5000,frozenCents:0,escrowCents:25000});assert.equal(await count('fund_holds'),0);
});
test('竞价冻结与释放按持有记录幂等，不能释放已释放的其他资金',async () => {
  await hold('bid-1');await hold('bid-1');assert.equal((await wallet()).frozenCents,11000);
  await transaction(pool,tx => release(tx,'bid-1',new Date()));await transaction(pool,tx => release(tx,'bid-1',new Date()));
  assert.deepEqual(await wallet(),{availableCents:30000,frozenCents:0,escrowCents:0});assert.equal(await count('ledger_entries'),6);
});
test('竞价替换事务失败时旧冻结保留，新冻结全部回滚',async () => {
  await hold('old-bid',11000);
  await assert.rejects(transaction(pool,async tx => {
    await tx.query('SELECT id FROM auctions WHERE id=$1 FOR UPDATE',[ids.auction]);
    const old=await userAccounts(tx,ids.buyer),next=await userAccounts(tx,ids.buyer2);
    await lockAccounts(tx,[old.available,old.frozen,next.available,next.frozen]);
    await freeze(tx,{holdId:'new-bid',auctionId:ids.auction,userId:ids.buyer2,amountCents:12000,now:new Date()});
    await release(tx,'old-bid',new Date());throw new Error('模拟竞拍版本更新失败');
  }),/模拟竞拍版本/);
  assert.equal((await wallet()).frozenCents,11000);assert.equal((await wallet(ids.buyer2)).availableCents,30000);
  assert.equal(await count('fund_holds'),1);
});
test('C可在同一事务冻结新报价并释放旧报价，双方账本守恒',async () => {
  await hold('old',11000);
  await transaction(pool,async tx => {
    await tx.query('SELECT id FROM auctions WHERE id=$1 FOR UPDATE',[ids.auction]);
    const a=await userAccounts(tx,ids.buyer),b=await userAccounts(tx,ids.buyer2);
    await lockAccounts(tx,[a.available,a.frozen,b.available,b.frozen]);
    await freeze(tx,{holdId:'new',auctionId:ids.auction,userId:ids.buyer2,amountCents:12000,now:new Date()});
    await release(tx,'old',new Date());
    await tx.query('UPDATE auctions SET current_bid_cents=12000,leader_id=$2,version=version+1 WHERE id=$1',[ids.auction,ids.buyer2]);
  });
  assert.equal((await wallet()).availableCents,30000);assert.equal((await wallet(ids.buyer2)).frozenCents,12000);
});
test('并发冻结同一钱包不能透支，管理员和卖家自买被冻结接口拒绝',async () => {
  const results=await Promise.allSettled([hold('bid-a',20000),hold('bid-b',20000)]);
  assert.equal(results.filter(r => r.status==='fulfilled').length,1);assert.equal((await wallet()).frozenCents,20000);
  await assert.rejects(hold('admin-bid',11000,ids.admin));await assert.rejects(hold('seller-bid',11000,ids.seller),/自己的商品/);
});
test('赢家冻结资金只转入对应竞拍订单，结算重试不再次扣款',async () => {
  await hold('winning-bid',11000);const orderId=randomUUID();
  await transaction(pool,async tx => {
    await tx.query(`INSERT INTO trade_orders(id,product_id,buyer_id,seller_id,kind,status,payment_mode,amount_cents,created_at)
      VALUES($1,$2,$3,$4,'AUCTION','PAID_ESCROW','IMMEDIATE_PAYMENT',11000,clock_timestamp())`,[orderId,ids.auctionProduct,ids.buyer,ids.seller]);
    await escrowHold(tx,'winning-bid',orderId,new Date());
  });
  await transaction(pool,tx => escrowHold(tx,'winning-bid',orderId,new Date()));
  assert.deepEqual(await wallet(),{availableCents:19000,frozenCents:0,escrowCents:11000});
  await assert.rejects(transaction(pool,tx => release(tx,'winning-bid',new Date())),/托管/);
});
test('文件授权只允许本人、管理员和已公开商品，学生证不公开',async () => {
  const fileId=randomUUID();
  await pool.query("INSERT INTO file_assets(id,owner_id,business_type,business_id,object_key,mime_type,size_bytes) VALUES($1,$2,'STUDENT_ID',$2,'private/demo-id','image/png',100)",[fileId,ids.seller]);
  const owner=await ctx(ids.seller),other=await ctx(ids.buyer),admin=await ctx(ids.admin);
  await transaction(pool,tx => authorizeFile(tx,owner.actor,fileId));await transaction(pool,tx => authorizeFile(tx,admin.actor,fileId));
  await assert.rejects(transaction(pool,tx => authorizeFile(tx,other.actor,fileId)),/无权访问/);
});
test('钱包流水与订单列表不泄露他人记录，平台查询限定管理员',async () => {
  const id=await order();
  assert.equal((await req('GET','/api/fixed-orders',ids.buyer2)).body.data.items.length,0);
  const entries=(await req('GET','/api/wallet/entries',ids.buyer2)).body.data.items;
  assert.equal(entries.length,1);assert.equal(entries[0].businessType,'SEED_FUNDING');
  assert.equal((await req('GET',`/api/fixed-orders/${id}`,ids.seller2)).status,403);
  assert.equal((await req('GET','/api/admin/reconciliation',ids.admin)).body.data.ok,true);
});
test('对账能发现订单托管与业务金额不一致，而不只检查借贷总额',async () => {
  const id=await order();await pool.query('UPDATE trade_orders SET amount_cents=10001 WHERE id=$1',[id]);
  const result=await reconcile(pool);assert.equal(result.ok,false);assert.equal(result.issues[0]?.type,'ORDER_ESCROW_MISMATCH');
  await pool.query('UPDATE trade_orders SET amount_cents=10000 WHERE id=$1',[id]);
});
test('多批清理报告hasMore，重复任务不会新增退款流水',async () => {
  await create();await create(ids.buyer2,ids.fixedProduct2);await advance(31);
  const service=new FixedOrderService(pool,config);
  assert.equal((await service.expireBatch('page-1',1)).hasMore,true);
  assert.equal((await service.expireBatch('page-2',1)).processed,1);
  assert.equal((await service.expireBatch('page-3',1)).processed,0);assert.equal(await count('credit_events'),2);
});
test('卖家取消两次降至60仍能发布，第三次降至40后发布权限被拒绝',async () => {
  for (let i=0;i<3;i++) {
    const id=await order();await action(id,'pay');await action(id,'cancel',ids.seller);
    const seller=await ctx(ids.seller);
    assert.equal(seller.actor.creditScore,100-(i+1)*20);
    if (i<2) await transaction(pool,tx => requirePublicationEligibility(tx,seller.actor));
    else await assert.rejects(transaction(pool,tx => requirePublicationEligibility(tx,seller.actor)),/低于60/);
  }
});
test('商品发布权限拒绝未审证件与非卖家，读取数据库中的最新信用分',async () => {
  const seller=await ctx(ids.seller);
  await pool.query("UPDATE seller_verifications SET status='PENDING' WHERE seller_id=$1",[ids.seller]);
  await assert.rejects(transaction(pool,tx => requirePublicationEligibility(tx,seller.actor)),/学生证/);
  const buyer=await ctx(ids.buyer);
  await assert.rejects(transaction(pool,tx => requirePublicationEligibility(tx,buyer.actor)));
});
test('账号停用不阻止历史订单退款或结算，停用买家不能发起新扣款',async () => {
  const id=await order();await advance(31);
  await pool.query("UPDATE users SET status='DISABLED' WHERE id=$1",[ids.buyer]);
  assert.equal((await runJob()).body.data.processed,1);
  const balance=(await pool.query("SELECT balance_cents FROM wallet_accounts WHERE owner_type='USER' AND owner_id=$1 AND account_type='AVAILABLE'",[ids.buyer])).rows[0];
  assert.equal(balance.balance_cents,'30000');
  await assert.rejects(hold('disabled-buyer'));
  assert.equal((await req('GET',`/api/fixed-orders/${id}`,ids.admin)).body.data.status,'EXPIRED_REFUNDED');
});
test('驳回理由在共享数据库中也为必填，不能写入空理由审核',async () => {
  await assert.rejects(pool.query("INSERT INTO product_reviews(id,product_id,reviewer_id,version,decision) VALUES($1,$2,$3,1,'REJECTED')",[randomUUID(),ids.fixedProduct,ids.admin]));
  await assert.rejects(pool.query("INSERT INTO seller_verifications(id,seller_id,status,reviewer_id,reason) VALUES($1,$2,'REJECTED',$3,'  ')",[randomUUID(),ids.seller,ids.admin]));
});

async function draft(title='全新校园笔记本',extra:object={}){
 const r=await req('POST','/api/products',ids.seller,{title,description:'保存完好，校园面交',category:'图书',saleMode:'FIXED',priceCents:5000,assetIds:[],...extra});assert.equal(r.status,201,JSON.stringify(r.body));return r.body.data;
}
async function shipped(){const id=await order();await action(id,'pay');await action(id,'ship',ids.seller);return id;}
async function bid(amountCents:number,as=ids.buyer,k:string=randomUUID()){return req('POST',`/api/auctions/${ids.auction}/bids`,as,{amountCents},k);}
async function readyAsset(purpose='PRODUCT'){
 const data=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6ZQAAAABJRU5ErkJggg==','base64');
 const p=await req('POST','/api/assets',ids.seller,{purpose,mimeType:'image/png',sizeBytes:data.length});assert.equal(p.status,200);
 const put=await app.inject({method:'PUT',url:p.body.data.url,headers:{'content-type':'image/png'},payload:data});assert.equal(put.statusCode,204,put.body);
 const confirmed=await req('POST',`/api/assets/${p.body.data.id}/confirm`,ids.seller,{});assert.equal(confirmed.status,200,JSON.stringify(confirmed.body));return{id:p.body.data.id,url:p.body.data.url,data};
}
test('B商品：版本编辑、提交审核、管理员驳回与重新提交、版本历史不可改',async()=>{
 const d=await draft();assert.equal((await req('POST',`/api/products/${d.id}/submit`,ids.seller,{version:1})).body.data.allowed,true);
 assert.equal((await req('POST',`/api/products/${d.id}/review`,ids.buyer,{version:1,decision:'APPROVED'})).status,403);
 assert.equal((await req('POST',`/api/products/${d.id}/review`,ids.admin,{version:2,decision:'APPROVED'})).status,409);
 assert.equal((await req('POST',`/api/products/${d.id}/review`,ids.admin,{version:1,decision:'REJECTED',reason:''})).status,422);
 assert.equal((await req('POST',`/api/products/${d.id}/review`,ids.admin,{version:1,decision:'REJECTED',reason:'补充描述'})).status,200);
 const edited=await draft('补充说明的书',{id:d.id,version:1});assert.equal(edited.version,2);
 await req('POST',`/api/products/${d.id}/submit`,ids.seller,{version:2});
 assert.equal((await req('POST',`/api/products/${d.id}/review`,ids.admin,{version:2,decision:'APPROVED',reason:'资料齐全'})).status,200);
 const history=await req('GET',`/api/products/${d.id}/history`,ids.seller);assert.equal(history.body.data.versions.length,2);assert.equal(history.body.data.reviews.length,2);
 assert.equal((await req('GET',`/api/products/${d.id}/history`,ids.buyer)).status,403);
 await assert.rejects(pool.query("UPDATE product_versions SET snapshot='{}' WHERE product_id=$1",[d.id]),/immutable/);
});
test('C违禁词：10组规范化与字面匹配、再次原文提交留痕、幂等重放和CSV重复行',async()=>{
 await req('POST','/api/admin/terms',ids.admin,{term:'考试答案',enabled:true});await req('POST','/api/admin/terms',ids.admin,{term:'ABC',enabled:true});
 const cases:[string,boolean][]=[['考试答案',true],['出售考试答案资料',true],['abc',true],['ＡＢＣ',true],['AbC',true],['违禁甲',true],['正常图书',false],['考 试答案',false],['A B C',false],['违禁乙',true],['出售学生证',true],['转让身份证',true],['二手药品',true]];
 for(const[t,hit]of cases){const d=await draft(t),r=await req('POST',`/api/products/${d.id}/submit`,ids.seller,{version:1});assert.equal(r.body.data.allowed,!hit,t);}
 const d=await draft('违禁甲'),k=randomUUID();
 await req('POST',`/api/products/${d.id}/submit`,ids.seller,{version:1},k);const n=await count('interception_logs');
 await req('POST',`/api/products/${d.id}/submit`,ids.seller,{version:1},k);assert.equal(await count('interception_logs'),n);
 await req('POST',`/api/products/${d.id}/submit`,ids.seller,{version:1});assert.equal(await count('interception_logs'),n+1);
 const logs=await req('GET','/api/admin/interceptions?word='+encodeURIComponent('违禁甲'),ids.admin);assert.equal(logs.body.data.items.filter((v:any)=>v.product_id===d.id).length,2);
 const csv=await app.inject({url:'/api/admin/interceptions.csv?word='+encodeURIComponent('违禁甲'),headers:{authorization:`Bearer ${tokens.get(ids.admin)}`}});assert.equal(csv.statusCode,200);assert.equal(csv.body.split(d.id).length-1,2);
 assert.equal((await req('GET','/api/admin/interceptions',ids.buyer)).status,403);
});
test('B提现：50元拆为49净额和1元费用，并发重试不重复扣款',async()=>{
 const k=randomUUID(),rs=await Promise.all(Array.from({length:6},()=>req('POST','/api/withdrawals',ids.buyer,{grossCents:5000},k)));
 assert.ok(rs.every(r=>r.status===200));assert.equal(rs[0]!.body.data.netCents,4900);assert.equal(rs[0]!.body.data.feeCents,100);assert.equal((await wallet()).availableCents,25000);assert.equal(await count('withdrawals'),1);
 assert.equal((await req('POST','/api/withdrawals',ids.buyer,{grossCents:5001},k)).status,409);
 assert.equal((await req('POST','/api/withdrawals',ids.buyer,{grossCents:4999})).status,422);
 assert.equal((await req('POST','/api/withdrawals',ids.admin,{grossCents:5000})).status,403);
});
for(const [decision,refund]of [['REFUND_BUYER',10000],['PARTIAL_REFUND',3000],['PAY_SELLER',0]]as const)test(`B维权：${decision}双方陈述、托管拆分与重复裁决`,async()=>{
 const id=await shipped(),d=await req('POST',`/api/orders/${id}/dispute`,ids.buyer,{note:'买家事实陈述'}),did=d.body.data.id;
 const input={decision,refundCents:refund,reason:'核验双方证据后裁决'},k=randomUUID();
 assert.equal((await req('POST',`/api/disputes/${did}/resolve`,ids.admin,input,k)).status,409);
 assert.equal((await action(id,'receive')).status,409);
 assert.equal((await req('POST',`/api/orders/${id}/dispute`,ids.buyer2,{note:'冒充'})).status,403);
 await req('POST',`/api/orders/${id}/dispute`,ids.seller,{note:'卖家事实陈述'});
 assert.equal((await req('POST',`/api/disputes/${did}/resolve`,ids.admin,input,k)).status,200);
 assert.equal((await req('POST',`/api/disputes/${did}/resolve`,ids.admin,input,k)).status,200);
 assert.equal((await wallet()).availableCents,20000+refund);assert.equal((await wallet(ids.seller)).availableCents,20000-refund);
 assert.equal((await pool.query('SELECT status FROM trade_orders WHERE id=$1',[id])).rows[0].status,'RESOLVED');
 assert.equal((await req('POST',`/api/disputes/${did}/resolve`,ids.admin,input)).status,409);
});
test('B评价：完成订单后好评一次增加卖家1分，重试不重复加分',async()=>{
 const id=await shipped();assert.equal((await req('POST',`/api/orders/${id}/rating`,ids.buyer,{positive:true,note:'好评'})).status,409);await action(id,'receive');
 const k=randomUUID();await req('POST',`/api/orders/${id}/rating`,ids.buyer,{positive:true,note:'好评'},k);await req('POST',`/api/orders/${id}/rating`,ids.buyer,{positive:true,note:'好评'},k);
 assert.equal((await pool.query('SELECT credit_score FROM users WHERE id=$1',[ids.seller])).rows[0].credit_score,101);assert.equal(await count('ratings'),1);
});
test('C竞拍：105拒绝110成功冻结、被超价全额解冻、请求重放与余额不足回滚',async()=>{
 const low=await bid(10500);assert.equal(low.body.data.committed,false);assert.equal(low.body.data.cloud.code,'BID_TOO_LOW');assert.equal((await wallet()).frozenCents,0);
 const k=randomUUID(),r=await bid(11000,ids.buyer,k);assert.equal(r.body.data.committed,true);assert.equal((await wallet()).frozenCents,11000);
 const replay=await bid(11000,ids.buyer,k);assert.deepEqual(replay.body.data,r.body.data);assert.equal((await bid(12000,ids.buyer,k)).status,409);
 assert.equal((await bid(12000,ids.buyer2)).body.data.committed,true);assert.equal((await wallet()).frozenCents,0);assert.equal((await wallet()).availableCents,30000);
 assert.equal((await bid(40000)).status,422);assert.equal((await wallet(ids.buyer2)).frozenCents,12000);
 assert.equal((await bid(13000,ids.seller)).status,403);assert.equal((await bid(13000,ids.admin)).status,403);
});
test('C竞拍：11:56延至12:01、11:50不延时，截止后拒绝',async()=>{
 const p:any={auction:{seller_id:ids.seller,status:'ACTIVE',version:4,current_cents:10000,increment_cents:1000,ends_at:'2026-11-27T12:00:00+08:00'},bidder_id:ids.buyer,bidder_role:'student',amount_cents:11000,now:'2026-11-27T11:56:00+08:00'};
 assert.equal(evaluateBid(p).ends_at,'2026-11-27T04:01:00.000Z');assert.equal(evaluateBid({...p,now:'2026-11-27T11:50:00+08:00'}).extended,false);assert.equal(evaluateBid({...p,now:p.auction.ends_at}).code,'AUCTION_ENDED');
 await pool.query("UPDATE auctions SET ends_at=clock_timestamp()+interval '4 minutes' WHERE id=$1",[ids.auction]);
 const r=await bid(11000);assert.equal(r.body.data.cloud.extended,true);assert.equal(r.body.data.committed,true);
});
test('C竞拍：并发相同最低价仅一人成功；版本变化重判后不重复冻结',async()=>{
 const rs=await Promise.all([bid(11000),bid(11000,ids.buyer2)]);assert.equal(rs.filter(r=>r.body.data.committed).length,1);assert.equal(await count('bids'),1);assert.equal((await pool.query("SELECT count(*) FROM fund_holds WHERE status='ACTIVE'")).rows[0].count,'1');
});
test('同一买家加价复用旧冻结，资金不足时完整保留原出价',async()=>{
 assert.equal((await bid(25000)).body.data.committed,true);
 assert.equal((await wallet()).availableCents,5000);
 assert.equal((await bid(26000)).body.data.committed,true);
 assert.equal((await wallet()).availableCents,4000);assert.equal((await wallet()).frozenCents,26000);
 const entries=await count('ledger_entries');
 assert.equal((await bid(31000)).status,422);
 assert.equal(await count('ledger_entries'),entries);assert.equal((await wallet()).frozenCents,26000);
 assert.equal((await pool.query("SELECT amount_cents FROM bids WHERE status='LEADING_LOCKED'")).rows[0].amount_cents,'26000');
});
test('云判定记录仅对出价人和管理员可见，拒绝与成功均可核验',async()=>{
 await bid(10500);await bid(11000);
 const mine=(await req('GET','/api/state',ids.buyer)).body.data.decisions;
 assert.equal(mine.length,2);assert.ok(mine.some((d:any)=>d.output.code==='BID_TOO_LOW'));
 assert.equal((await req('GET','/api/state',ids.buyer2)).body.data.decisions.length,0);
 assert.equal((await req('GET','/api/state',ids.admin)).body.data.decisions.length,2);
});
test('C竞拍：云端失败与伪造判定均不改变钱包、竞拍和账本',async()=>{
 const before=await count('ledger_entries');const c=await ctx(ids.buyer);
 const failing=new AuctionService(pool,{source:'FUNCTIONGRAPH',judge:async()=>{throw Error('network unavailable');}});await assert.rejects(failing.bid(c,'fail-key',ids.auction,11000));
 const malformed=new AuctionService(pool,{source:'FUNCTIONGRAPH',judge:async p=>({...evaluateBid(p),minimum_cents:1})});await assert.rejects(malformed.bid(c,'bad-key',ids.auction,11000),/快照/);
 assert.equal(await count('ledger_entries'),before);assert.equal(await count('bids'),0);assert.equal((await wallet()).frozenCents,0);
});
test('C竞拍：赢家托管、重复维护只结算一次、竞拍订单发货收货和无出价流拍',async()=>{
 await bid(11000);await advance(24*60+1);const svc=new AuctionService(pool,localJudge);assert.equal(await svc.settleOne(ids.auction),true);assert.equal(await svc.settleOne(ids.auction),false);
 const o=(await pool.query("SELECT * FROM trade_orders WHERE kind='AUCTION'")).rows[0];assert.equal(o.status,'PAID_ESCROW');assert.equal((await wallet()).frozenCents,0);assert.equal((await wallet()).escrowCents,11000);
 assert.equal((await req('POST',`/api/orders/${o.id}/ship`,ids.seller,{})).status,200);assert.equal((await req('POST',`/api/orders/${o.id}/receive`,ids.buyer,{})).status,200);assert.equal((await wallet(ids.seller)).availableCents,21000);
});
test('C竞拍：无出价流拍不生成订单和资金流水',async()=>{
 await advance(24*60+1);const n=await count('ledger_entries');assert.equal(await new AuctionService(pool,localJudge).settleOne(ids.auction),true);assert.equal(await count('trade_orders'),0);assert.equal(await count('ledger_entries'),n);
});
test('C文件：上传确认后不可覆盖、学生证不公开、到期签名拒绝、证件提交审核',async()=>{
 const f=await readyAsset('STUDENT_ID');
 assert.equal((await app.inject({method:'PUT',url:f.url,headers:{'content-type':'image/png'},payload:f.data})).statusCode,409);
 assert.equal((await req('GET',`/api/assets/${f.id}/download`,ids.buyer)).status,403);
 assert.equal((await req('GET',`/api/assets/${f.id}/download`)).status,403);
 const sign=(await req('GET',`/api/assets/${f.id}/download`,ids.admin)).body.data;
 assert.equal((await app.inject({url:sign.url})).statusCode,200);
 assert.equal((await app.inject({url:sign.url.replace(/expires=\d+/,'expires=1')})).statusCode,403);
 const v=await req('POST','/api/verifications',ids.seller,{assetId:f.id});assert.equal(v.status,200);
 assert.equal((await req('POST',`/api/verifications/${v.body.data.id}/review`,ids.admin,{decision:'APPROVED',reason:'核验证件'})).status,200);
});
test('C商品图片：必须绑定审核通过的商品后才允许公开签名',async()=>{
 const f=await readyAsset();assert.equal((await req('GET',`/api/assets/${f.id}/download`)).status,403);
 const d=await draft('带图片的书',{assetIds:[f.id]});await req('POST',`/api/products/${d.id}/submit`,ids.seller,{version:1});await req('POST',`/api/products/${d.id}/review`,ids.admin,{version:1,decision:'APPROVED',reason:'通过'});
 assert.equal((await req('GET',`/api/assets/${f.id}/download`)).status,200);
 assert.deepEqual((await req('GET',`/api/products/${d.id}`)).body.data.assetIds,[f.id]);
 assert.deepEqual((await req('GET','/api/products')).body.data.items.find((p:any)=>p.id===d.id).assetIds,[f.id]);
 assert.equal((await req('GET','/api/state',ids.seller)).status,200);
 const html=await app.inject({url:'/'});assert.equal(html.statusCode,200);assert.match(html.body,/拾光校园集市/);
});
test('OBS确认使用原始二进制图片流，并校验复制前后的对象一致性',async()=>{
 const prepared=(await req('POST','/api/assets',ids.seller,{purpose:'PRODUCT',mimeType:'image/png',sizeBytes:16})).body.data;
 await pool.query("UPDATE file_assets SET storage='OBS' WHERE id=$1",[prepared.id]);
 const svc=new AssetService(pool),header=Buffer.from('89504e470d0a1a0a0000000000000000','hex');
 const metadata={ContentLength:16,ContentType:'image/png',ETag:'"binary-etag"'};
 (svc as any).obs={
  getObjectMetadata:async()=>({CommonMsg:{Status:200},InterfaceResult:metadata}),
  getObject:async(input:any)=>{assert.equal(input.SaveAsStream,true);assert.equal(input.Range,'bytes=0-15');return{CommonMsg:{Status:206},InterfaceResult:{Content:Readable.from([header.subarray(0,4),header.subarray(4)])}};},
  copyObject:async(input:any)=>{assert.equal(input.CopySourceIfMatch,'binary-etag');return{CommonMsg:{Status:200},InterfaceResult:{ETag:'binary-etag'}};},
 };
 assert.equal((await svc.confirm(await ctx(ids.seller),'obs-binary-confirm',prepared.id)).status,'READY');
});
