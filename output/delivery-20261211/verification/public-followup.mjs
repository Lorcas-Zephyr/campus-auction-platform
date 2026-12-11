import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
const base='https://121.36.100.86',tokens={},results=[];
async function api(path,body,who){
 if(who&&!tokens[who]){const r=await fetch(base+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({login:who,password:'CampusDemo!2026'}),signal:AbortSignal.timeout(30000)});assert.equal(r.status,200);tokens[who]=(await r.json()).data.token;}
 const r=await fetch(base+path,{method:body===undefined?'GET':'POST',headers:{...(who?{Authorization:'Bearer '+tokens[who]}:{}),...(body===undefined?{}:{'Content-Type':'application/json','Idempotency-Key':randomUUID()})},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(30000)});const j=await r.json();assert.equal(j.code,'OK',j.message);return j.data;
}
function pass(name,detail){results.push({name,status:'PASS',at:new Date().toISOString(),detail});}
const out={date:'2026-12-11',purpose:'新增公网录屏拍卖的履约收尾，单独记录，不计入原20项',results};
try{
 const before=await api('/api/state',undefined,'admin');const p=before.products.find(x=>x.title==='公网云判定演示 1211');assert.ok(p);out.productId=p.id;
 const auction=before.auctions.find(x=>x.product_id===p.id);assert.ok(auction);out.auctionId=auction.id;assert.ok(Date.now()>Date.parse(auction.ends_at));
 out.maintenance=await api('/api/admin/maintenance',{},'admin');
 let state=await api('/api/state',undefined,'demo1211_mxhs5poca');let orders=state.orders.filter(x=>x.product_id===p.id);assert.equal(orders.length,1);let order=orders[0];out.orderId=order.id;pass('新增录屏拍卖自然截止生成唯一110元订单',{status:order.status,amount:order.amount_cents});
 if(order.status==='PAID_ESCROW')await api('/api/orders/'+order.id+'/ship',{},'seller1');
 order=await api('/api/fixed-orders/'+order.id,undefined,'demo1211_mxhs5poca');
 if(order.status==='SHIPPED')await api('/api/orders/'+order.id+'/receive',{},'demo1211_mxhs5poca');
 order=await api('/api/fixed-orders/'+order.id,undefined,'demo1211_mxhs5poca');assert.equal(order.status,'COMPLETED');pass('新增录屏订单发货收货完成',{orderId:order.id,status:order.status});
 const b=await api('/api/admin/reconciliation',undefined,'admin');await api('/api/admin/maintenance',{},'admin');out.finalReconciliation=await api('/api/admin/reconciliation',undefined,'admin');assert.equal(out.finalReconciliation.ok,true);assert.equal(b.ledgerEntryCount,out.finalReconciliation.ledgerEntryCount);pass('收尾后重复维护无新流水且最终对账通过',out.finalReconciliation);out.completed=true;
}catch(e){out.error=String(e.stack||e);out.completed=false;process.exitCode=1;}
await writeFile(new URL('./public-followup.json',import.meta.url),JSON.stringify(out,null,2));console.log(JSON.stringify(out,null,2));
