import { randomUUID } from 'node:crypto';
import { type Database, type Tx, transaction } from './db.js';
import { AppError, audit, businessNow, digest, idempotent, money, requireRole, type Context } from './core.js';
import { escrowHold, freeze, lockAccounts, release, userAccounts } from './wallet.js';
import { functionGraphInvoker, parseFunctionResult, type FunctionInvoker } from './functiongraph.js';
export interface BidInput { auction:{seller_id:string;status:string;version:number;current_cents:number;increment_cents:number;ends_at:string};bidder_id:string;bidder_role:string;amount_cents:number;now:string }
export interface Decision {accepted:boolean;code:string;version:number;minimum_cents:number;extended:boolean;ends_at:string}
export interface Judge {source:string;judge(payload:BidInput):Promise<Decision>}
export function evaluateBid(p:BidInput):Decision {
 const a=p.auction,now=Date.parse(p.now),end=Date.parse(a.ends_at);let code='OK';
 if(p.bidder_role!=='student')code='ROLE_FORBIDDEN';else if(p.bidder_id===a.seller_id)code='SELF_BID';else if(a.status!=='ACTIVE')code='AUCTION_INACTIVE';else if(now>=end)code='AUCTION_ENDED';else if(p.amount_cents<a.current_cents+a.increment_cents)code='BID_TOO_LOW';
 const accepted=code==='OK',extended=accepted&&end-now<=300000;
 return{accepted,code,version:a.version,minimum_cents:a.current_cents+a.increment_cents,extended,ends_at:new Date(extended?Math.max(end,now+300000):end).toISOString()};
}
export function configuredJudge(invoke?:FunctionInvoker):Judge {
 const mode=process.env.BID_JUDGE_MODE??'UNCONFIGURED';
 if(mode==='LOCAL_TEST'&&process.env.NODE_ENV!=='production')return{source:'LOCAL_TEST',judge:async p=>evaluateBid(p)};
 return{source:'FUNCTIONGRAPH',async judge(p){
  const urn=process.env.FUNCTIONGRAPH_BID_URN;
  if(urn){
   if(!/^urn:fss:[a-z0-9-]+:[a-f0-9]{32}:function:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/.test(urn))throw new AppError(503,'CLOUD_CONFIG','云函数标识无效');
   const call=invoke??functionGraphInvoker();
   try{
    const r=await call(urn,p);
    if(r.status!==200)throw new Error('Function failed');
    return parseFunctionResult(r.result) as Decision;
   }catch{throw new AppError(503,'CLOUD_UNAVAILABLE','云端判定暂不可用，未发生资金变动');}
  }
  const endpoint=process.env.FUNCTIONGRAPH_BID_URL,secret=process.env.C_FUNCTION_SECRET;
  if(!endpoint||!secret||secret.length<24||new URL(endpoint).protocol!=='https:')throw new AppError(503,'CLOUD_CONFIG','尚未配置华为云出价判定');
  try{
   const r=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json','x-service-key':secret},body:JSON.stringify(p),redirect:'error',signal:AbortSignal.timeout(5000)});
   if(!r.ok)throw new Error('status');
   const reader=r.body!.getReader();let bytes=0,chunks:Uint8Array[]=[];
   while(true){const {value,done}=await reader.read();if(done)break;bytes+=value.length;if(bytes>65536){await reader.cancel();throw new Error('large');}chunks.push(value);}
   let result=JSON.parse(Buffer.concat(chunks).toString());
   if('statusCode' in result){if(result.statusCode!==200)throw new Error('wrapper');result=typeof result.body==='string'?JSON.parse(result.body):result.body;}
   return result as Decision;
  }catch{throw new AppError(503,'CLOUD_UNAVAILABLE','云端判定暂不可用，未发生资金变动');}
 }};
}
const retry=()=>new AppError(409,'REJUDGE','竞拍快照已变化');
export class AuctionService {
 constructor(private pool:Database,public judge:Judge=configuredJudge()){}
 async bid(c:Context,key:string,id:string,amount:number){
  requireRole(c.actor,'BUYER');if(!Number.isSafeInteger(amount)||amount<=0||amount>1e12)throw new AppError(422,'INVALID_AMOUNT','出价须为有效整数分');
  if(!/^[\x21-\x7e]{1,128}$/.test(key))throw new AppError(400,'IDEMPOTENCY_KEY_REQUIRED','请提供幂等键');
  const scope=`auction:bid:${c.actor.id}`,input={id,amount};
  for(let attempt=0;attempt<3;attempt++){
   // 已提交请求直接重放，不因云故障或拍卖结束丢失原结果。
   const prior=(await this.pool.query('SELECT * FROM idempotency_records WHERE scope=$1 AND key=$2',[scope,key])).rows[0];
   if(prior){if(prior.request_hash!==digest(input))throw new AppError(409,'IDEMPOTENCY_CONFLICT','同一幂等键不能用于不同出价');return prior.result_json;}
   const snapshot=await transaction(this.pool,async tx=>{
    const row=(await tx.query('SELECT a.*,p.seller_id,p.status AS product_status FROM auctions a JOIN products p ON p.id=a.product_id WHERE a.id=$1',[id])).rows[0];
    if(!row)throw new AppError(404,'NOT_FOUND','竞拍不存在');const now=await businessNow(tx);const clock=(await tx.query('SELECT version FROM business_clock WHERE id=1')).rows[0].version;
    return{row,now,clock};
   });
   const a=snapshot.row,payload:BidInput={auction:{seller_id:a.seller_id,status:a.status,version:a.version,current_cents:money(a.current_bid_cents),increment_cents:money(a.increment_cents),ends_at:a.ends_at.toISOString()},bidder_id:c.actor.id,bidder_role:'student',amount_cents:amount,now:snapshot.now.toISOString()};
   const decision=await this.judge.judge(payload),expected=evaluateBid(payload);
   if(!decision||decision.accepted!==expected.accepted||decision.code!==expected.code||decision.version!==expected.version||decision.minimum_cents!==expected.minimum_cents||decision.extended!==expected.extended||Date.parse(decision.ends_at)!==Date.parse(expected.ends_at))throw new AppError(502,'CLOUD_RESPONSE','云判定与请求快照不一致，未发生资金变动');
   try{return await transaction(this.pool,tx=>idempotent(tx,scope,key,input,async()=>{
    await tx.query('SELECT id FROM products WHERE id=$1 FOR UPDATE',[a.product_id]);
    const locked=(await tx.query('SELECT a.*,p.status AS product_status FROM auctions a JOIN products p ON p.id=a.product_id WHERE a.id=$1 FOR UPDATE OF a',[id])).rows[0],now=await businessNow(tx),clock=(await tx.query('SELECT version FROM business_clock WHERE id=1')).rows[0].version;
    if(locked.version!==a.version||locked.status!==a.status||locked.ends_at.getTime()!==a.ends_at.getTime()||clock!==snapshot.clock)throw retry();
    if(decision.accepted&&(locked.ends_at<=now||(!decision.extended&&locked.ends_at.getTime()-now.getTime()<=300000)))throw retry();
    const decisionId=randomUUID();await tx.query('INSERT INTO cloud_decisions VALUES($1,$2,$3,$4,$5,$6,$7)',[decisionId,id,c.actor.id,this.judge.source,JSON.stringify(payload),JSON.stringify(decision),now]);
    if(!decision.accepted){await audit(tx,c,'BID_REJECTED',id,{decisionId,code:decision.code});return{committed:false,source:this.judge.source,cloud:decision,decisionId};}
    if(locked.product_status!=='ON_SALE')throw new AppError(409,'PRODUCT_UNAVAILABLE','商品不在售');
    const old=(await tx.query("SELECT * FROM bids WHERE auction_id=$1 AND status='LEADING_LOCKED' FOR UPDATE",[id])).rows[0];
    const users=[c.actor.id,...(old?[old.bidder_id]:[])],accounts=[] as string[];
    for(const uid of [...new Set(users)].sort()){const w=await userAccounts(tx,uid,true);accounts.push(w.available,w.frozen);}
    await lockAccounts(tx,accounts);const bidId=randomUUID();
    // 同一买家加价可以复用本笔竞拍的旧冻结；整笔事务失败时旧占用自动恢复。
    if(old?.bidder_id===c.actor.id)await release(tx,old.id,now);
    await freeze(tx,{holdId:bidId,auctionId:id,userId:c.actor.id,amountCents:amount,now});
    if(old){if(old.bidder_id!==c.actor.id)await release(tx,old.id,now);await tx.query("UPDATE bids SET status='OUTBID_RELEASED' WHERE id=$1",[old.id]);}
    await tx.query("INSERT INTO bids(id,auction_id,bidder_id,amount_cents,status,idempotency_key,decision_id,created_at) VALUES($1,$2,$3,$4,'LEADING_LOCKED',$5,$6,$7)",[bidId,id,c.actor.id,amount,key,decisionId,now]);
    await tx.query('UPDATE auctions SET current_bid_cents=$2,leader_id=$3,ends_at=$4,version=version+1 WHERE id=$1',[id,amount,c.actor.id,decision.ends_at]);
    await audit(tx,c,'BID_COMMITTED',id,{bidId,decisionId,amount,source:this.judge.source});return{committed:true,bidId,decisionId,source:this.judge.source,cloud:decision};
   }));}catch(e){if(e instanceof AppError&&e.code==='REJUDGE')continue;throw e;}
  }
  throw new AppError(409,'CONCURRENT_UPDATE','竞拍正在变化，请使用原幂等键重试');
 }
 async settleOne(id:string){return transaction(this.pool,async tx=>{
  const ref=(await tx.query('SELECT product_id FROM auctions WHERE id=$1',[id])).rows[0];if(!ref)throw new AppError(404,'NOT_FOUND','竞拍不存在');
  await tx.query('SELECT id FROM products WHERE id=$1 FOR UPDATE',[ref.product_id]);
  const a=(await tx.query('SELECT a.*,p.seller_id FROM auctions a JOIN products p ON p.id=a.product_id WHERE a.id=$1 FOR UPDATE OF a',[id])).rows[0],now=await businessNow(tx);
  if(a.status!=='ACTIVE'||a.ends_at>now)return false;
  const bid=(await tx.query("SELECT * FROM bids WHERE auction_id=$1 AND status='LEADING_LOCKED' FOR UPDATE",[id])).rows[0];
  if(bid){const orderId=randomUUID();await tx.query("INSERT INTO trade_orders(id,product_id,buyer_id,seller_id,kind,status,payment_mode,amount_cents,paid_at,created_at) VALUES($1,$2,$3,$4,'AUCTION','PAID_ESCROW','IMMEDIATE_PAYMENT',$5,$6,$6)",[orderId,a.product_id,bid.bidder_id,a.seller_id,bid.amount_cents,now]);await escrowHold(tx,bid.id,orderId,now);await tx.query("UPDATE bids SET status='WINNER_ESCROWED' WHERE id=$1",[bid.id]);}
  await tx.query("UPDATE auctions SET status='SETTLED',version=version+1 WHERE id=$1",[id]);await tx.query("UPDATE products SET status='ENDED',version=version+1 WHERE id=$1",[a.product_id]);return true;
 });}
 async settleBatch(triggerId:string,limit=100){
  const runId=randomUUID();await this.pool.query("INSERT INTO job_runs(id,job_type,trigger_id,started_at) VALUES($1,'SETTLE_AUCTIONS',$2,clock_timestamp())",[runId,triggerId]);
  const ids=await transaction(this.pool,async tx=>(await tx.query("SELECT id FROM auctions WHERE status='ACTIVE' AND ends_at<=$1 ORDER BY ends_at,id LIMIT $2",[await businessNow(tx),limit])).rows);
  const result={runId,scanned:ids.length,processed:0,failed:0,errors:[] as {id:string;code:string}[],hasMore:ids.length===limit};
  for(const {id}of ids){try{if(await this.settleOne(id))result.processed++;}catch(e){result.failed++;result.errors.push({id,code:e instanceof AppError?e.code:'TRANSACTION_FAILED'});}}
  await this.pool.query('UPDATE job_runs SET finished_at=clock_timestamp(),result_summary=$2 WHERE id=$1',[runId,JSON.stringify(result)]);return result;
 }
}
