import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { demoIds, demoPassword } from '../src/seed.js';

const base=process.env.BASE_URL ?? 'http://127.0.0.1:3000';
const started=Date.now();
const prefix=randomUUID();
type Result={code:string;message:string;data:any};
async function call(path: string,token?: string,body?: unknown,key?: string): Promise<Result> {
  const result=await fetch(`${base}${path}`,{method:body===undefined?'GET':'POST',headers:{...(token?{Authorization:`Bearer ${token}`}:{ }),...(body!==undefined?{'Content-Type':'application/json'}:{}),...(key?{'Idempotency-Key':key}:{})},body:body===undefined?undefined:JSON.stringify(body)});
  const payload=await result.json() as Result;
  if (!result.ok) throw new Error(`${result.status} ${payload.code}: ${payload.message}`);
  return payload;
}
async function signIn(login: string) { return (await call('/api/auth/login',undefined,{login,password:demoPassword})).data.token as string; }
const buyer=await signIn('buyer1'),seller=await signIn('seller1'),admin=await signIn('admin');
const original=(await call('/api/clock')).data;
const contract=(await call('/api/contract')).data;
if (!original.demoClockEnabled || contract.paymentMode!=='ESCROW_CONFIRM') throw new Error('本演示需要 ENABLE_DEMO_CLOCK=true、FIXED_PAYMENT_MODE=ESCROW_CONFIRM');
const product=(await call(`/api/products/${demoIds.fixedProduct}`)).data;
if (product.status!=='ON_SALE' || product.reserved) throw new Error('台灯演示商品已交易或被占用，请使用新的演示库或先完成已有订单');
const initial=(await call('/api/wallet',buyer)).data.availableCents as number;
const sellerInitial=(await call('/api/wallet',seller)).data.availableCents as number;
let changedClock=false;
try {
  const first=(await call('/api/fixed-orders',buyer,{productId:demoIds.fixedProduct},`${prefix}:create`)).data;
  const retry=(await call('/api/fixed-orders',buyer,{productId:demoIds.fixedProduct},`${prefix}:create`)).data;
  assert.equal(first.order.id,retry.order.id);
  let wallet=(await call('/api/wallet',buyer)).data;
  assert.equal(wallet.availableCents,initial-10000);assert.equal(wallet.escrowCents,10000);
  console.log('1. 下单100元并重复提交：仅一笔订单；可用余额减少100元，托管100元。');
  await call('/api/admin/clock',admin,{now:new Date(new Date(original.now).getTime()+31*60000).toISOString()},`${prefix}:advance`);
  changedClock=true;
  const expired=(await call(`/api/fixed-orders/${first.order.id}`,buyer)).data;
  assert.equal(expired.status,'EXPIRED_REFUNDED');
  await call(`/api/fixed-orders/${first.order.id}`,buyer);
  wallet=(await call('/api/wallet',buyer)).data;
  assert.equal(wallet.availableCents,initial);assert.equal(wallet.escrowCents,0);
  const entries=(await call('/api/wallet/entries?limit=100',buyer)).data.items;
  assert.equal(entries.filter((entry: any) => entry.businessId===first.order.id && entry.businessType==='FIXED_EXPIRE_REFUND').length,1);
  console.log('2. 时间推进31分钟并重复清理：只退款一次；可用余额恢复，商品解锁。');
  const second=(await call('/api/fixed-orders',buyer,{productId:demoIds.fixedProduct},`${prefix}:repurchase`)).data;
  const id=second.order.id;
  await call(`/api/fixed-orders/${id}/pay`,buyer,{},`${prefix}:pay`);
  await call(`/api/fixed-orders/${id}/ship`,seller,{},`${prefix}:ship`);
  await call(`/api/fixed-orders/${id}/receive`,buyer,{},`${prefix}:receive`);
  await call(`/api/fixed-orders/${id}/receive`,buyer,{},`${prefix}:receive`);
  assert.equal((await call('/api/wallet',seller)).data.availableCents,sellerInitial+10000);
  const report=(await call('/api/admin/reconciliation',admin)).data;
  assert.equal(report.ok,true);
  console.log('3. 再次下单、确认付款、发货、重复收货：卖家仅收到100元，账本对账通过。');
  console.log(JSON.stringify({expiredOrderId:first.order.id,completedOrderId:id,reconciliation:report},null,2));
} finally {
  if (changedClock) await call('/api/admin/clock',admin,{now:new Date(new Date(original.now).getTime()+Date.now()-started).toISOString()},`${prefix}:restore-clock`);
  for (const token of [buyer,seller,admin]) await call('/api/auth/logout',token,{});
}
