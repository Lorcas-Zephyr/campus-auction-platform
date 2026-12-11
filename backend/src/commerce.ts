import { randomUUID } from 'node:crypto';
import { type Database, type Tx, transaction } from './db.js';
import { AppError, audit, businessNow, idempotent, money, requireOwner, requireRole, type Context } from './core.js';
import { account, escrowAccount, lockAccounts, transfer, userAccounts } from './wallet.js';
export async function lockTrade(tx:Tx,id:string){
 const ref=(await tx.query('SELECT product_id FROM trade_orders WHERE id=$1',[id])).rows[0];if(!ref)throw new AppError(404,'NOT_FOUND','订单不存在');
 await tx.query('SELECT id FROM products WHERE id=$1 FOR UPDATE',[ref.product_id]);return (await tx.query('SELECT * FROM trade_orders WHERE id=$1 FOR UPDATE',[id])).rows[0];
}
export class CommerceService {
 constructor(private pool:Database){}
 async withdraw(c:Context,key:string,gross:number){requireRole(c.actor,'BUYER','SELLER');
  return transaction(this.pool,tx=>idempotent(tx,`withdraw:${c.actor.id}`,key,{gross},async()=>{
   if(!Number.isSafeInteger(gross)||gross<5000||gross>1e12)throw new AppError(422,'MIN_WITHDRAWAL','每笔提现至少50元');
   const fee=Number((BigInt(gross)*2n+50n)/100n),net=gross-fee,id=randomUUID(),now=await businessNow(tx);
   const user=await userAccounts(tx,c.actor.id,true),dest=await account(tx,'SYSTEM','withdrawal','WITHDRAWAL_NET'),feeAccount=await account(tx,'SYSTEM','fee','PLATFORM_FEE');
   await lockAccounts(tx,[user.available,dest,feeAccount]);
   await transfer(tx,{eventId:`withdraw:${id}:net`,debit:user.available,credit:dest,amountCents:net,businessType:'WITHDRAWAL_NET',businessId:id,now});
   await transfer(tx,{eventId:`withdraw:${id}:fee`,debit:user.available,credit:feeAccount,amountCents:fee,businessType:'WITHDRAWAL_FEE',businessId:id,now});
   await tx.query("INSERT INTO withdrawals(id,user_id,gross_cents,fee_cents,net_cents,status,created_at) VALUES($1,$2,$3,$4,$5,'COMPLETED',$6)",[id,c.actor.id,gross,fee,net,now]);await audit(tx,c,'WITHDRAWAL_SIMULATED',id,{gross,fee,net});
   return{id,grossCents:gross,feeCents:fee,netCents:net,status:'COMPLETED',simulation:true};
  }));
 }
 async rate(c:Context,key:string,id:string,positive:boolean,note:string){requireRole(c.actor,'BUYER');return transaction(this.pool,tx=>idempotent(tx,`rate:${c.actor.id}`,key,{id,positive,note},async()=>{
  const o=await lockTrade(tx,id);requireOwner(c.actor,o.buyer_id);if(o.status!=='COMPLETED')throw new AppError(409,'INVALID_STATE_TRANSITION','完成订单后才可评价');
  const now=await businessNow(tx);await tx.query('INSERT INTO ratings VALUES($1,$2,$3,$4,$5,$6)',[randomUUID(),id,c.actor.id,positive,note,now]);
  if(positive){await tx.query("INSERT INTO credit_events(id,user_id,event_key,delta,reason,business_id,created_at) VALUES($1,$2,$3,1,'POSITIVE_RATING',$4,$5)",[randomUUID(),o.seller_id,`rating:${id}`,id,now]);await tx.query('UPDATE users SET credit_score=credit_score+1 WHERE id=$1',[o.seller_id]);}
  await audit(tx,c,'ORDER_RATED',id,{positive,note});return{orderId:id,positive};
 }));}
 async statement(c:Context,key:string,id:string,note:string){requireRole(c.actor,'BUYER','SELLER');return transaction(this.pool,tx=>idempotent(tx,`dispute:${c.actor.id}`,key,{id,note},async()=>{
  const o=await lockTrade(tx,id);if(![o.buyer_id,o.seller_id].includes(c.actor.id))throw new AppError(403,'FORBIDDEN','只有订单双方可以维权');
  if(!['SHIPPED','DISPUTED'].includes(o.status))throw new AppError(409,'INVALID_STATE_TRANSITION','只有已发货且未结算订单可维权');
  let d=(await tx.query("SELECT * FROM disputes WHERE order_id=$1 AND status='OPEN' FOR UPDATE",[id])).rows[0];const now=await businessNow(tx);
  if(!d){d=(await tx.query("INSERT INTO disputes(id,order_id,opened_by,status,created_at) VALUES($1,$2,$3,'OPEN',$4) RETURNING *",[randomUUID(),id,c.actor.id,now])).rows[0];await tx.query("UPDATE trade_orders SET status='DISPUTED',version=version+1 WHERE id=$1",[id]);}
  await tx.query('INSERT INTO dispute_statements VALUES($1,$2,$3,$4,$5)',[randomUUID(),d.id,c.actor.id,note,now]);
  await tx.query(`UPDATE disputes SET ${c.actor.id===o.buyer_id?'buyer_note':'seller_note'}=$2 WHERE id=$1`,[d.id,note]);await audit(tx,c,'DISPUTE_STATEMENT',d.id,{orderId:id});return{id:d.id,status:'OPEN'};
 }));}
 async resolve(c:Context,key:string,id:string,decision:'REFUND_BUYER'|'PARTIAL_REFUND'|'PAY_SELLER',refund:number,reason:string){requireRole(c.actor,'ADMIN');return transaction(this.pool,tx=>idempotent(tx,`resolve:${c.actor.id}`,key,{id,decision,refund,reason},async()=>{
  const ref=(await tx.query('SELECT order_id FROM disputes WHERE id=$1',[id])).rows[0];if(!ref)throw new AppError(404,'NOT_FOUND','维权不存在');
  const o=await lockTrade(tx,ref.order_id),d=(await tx.query('SELECT * FROM disputes WHERE id=$1 FOR UPDATE',[id])).rows[0];
  if([o.buyer_id,o.seller_id].includes(c.actor.id))throw new AppError(403,'SELF_REVIEW','当事人不能裁决');
  if(d.status!=='OPEN'||o.status!=='DISPUTED')throw new AppError(409,'INVALID_STATE_TRANSITION','维权已处理');
  if(!d.buyer_note||!d.seller_note)throw new AppError(409,'BOTH_STATEMENTS_REQUIRED','双方均提交陈述后才可裁决');
  const total=money(o.amount_cents);if(decision==='REFUND_BUYER')refund=total;else if(decision==='PAY_SELLER')refund=0;
  else if(!Number.isSafeInteger(refund)||refund<=0||refund>=total)throw new AppError(422,'INVALID_SPLIT','部分退款须大于0且小于订单总额');
  if(!reason.trim())throw new AppError(422,'REASON_REQUIRED','请填写裁决依据');
  const now=await businessNow(tx),escrow=await escrowAccount(tx,o.id),buyer=await userAccounts(tx,o.buyer_id),seller=await userAccounts(tx,o.seller_id);
  await lockAccounts(tx,[escrow,buyer.available,seller.available]);
  if(refund)await transfer(tx,{eventId:`dispute:${id}:refund`,debit:escrow,credit:buyer.available,amountCents:refund,businessType:'DISPUTE_REFUND',businessId:id,now});
  if(total-refund)await transfer(tx,{eventId:`dispute:${id}:seller`,debit:escrow,credit:seller.available,amountCents:total-refund,businessType:'DISPUTE_PAY_SELLER',businessId:id,now});
  await tx.query("UPDATE disputes SET status='RESOLVED',decision=$2,refund_cents=$3,reason=$4,reviewer_id=$5,resolved_at=$6 WHERE id=$1",[id,decision,refund,reason,c.actor.id,now]);
  await tx.query("UPDATE trade_orders SET status='RESOLVED',completed_at=$2,version=version+1 WHERE id=$1",[o.id,now]);await tx.query("UPDATE products SET status='ENDED',version=version+1 WHERE id=$1",[o.product_id]);await audit(tx,c,'DISPUTE_RESOLVED',id,{decision,refundCents:refund,sellerCents:total-refund,reason});return{id,refundCents:refund,sellerCents:total-refund};
 }));}
}
