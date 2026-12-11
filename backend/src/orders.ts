import { randomUUID } from 'node:crypto';
import type { Database, Tx } from './db.js';
import { transaction } from './db.js';
import { AppError, audit, businessNow, idempotent, money, requireOwner, requireRole, type Config, type Context } from './core.js';
import { escrowAccount, transfer, userAccounts } from './wallet.js';

type OrderRow = Record<string,any>;
const activeStates = ['WAITING_PAYMENT','PAID_ESCROW','SHIPPED','DISPUTED'];
export function orderView(row: OrderRow) {
  const iso = (value: Date|null) => value ? new Date(value).toISOString() : null;
  return { id:row.id, productId:row.product_id, buyerId:row.buyer_id, sellerId:row.seller_id, kind:row.kind,
    status:row.status, paymentMode:row.payment_mode, amountCents:money(row.amount_cents), version:row.version,
    createdAt:iso(row.created_at), expiresAt:iso(row.expires_at), paidAt:iso(row.paid_at), shippedAt:iso(row.shipped_at), completedAt:iso(row.completed_at) };
}
async function lockOrder(tx: Tx, id: string): Promise<OrderRow> {
  const reference = (await tx.query('SELECT product_id FROM trade_orders WHERE id=$1', [id])).rows[0];
  if (!reference) throw new AppError(404,'NOT_FOUND','订单不存在');
  // 所有固定订单操作统一采用商品 -> 订单 -> 账户的锁顺序。
  await tx.query('SELECT id FROM products WHERE id=$1 FOR UPDATE', [reference.product_id]);
  return (await tx.query('SELECT * FROM trade_orders WHERE id=$1 FOR UPDATE', [id])).rows[0];
}
function mayRead(context: Context, order: OrderRow): void {
  if (context.actor.role !== 'ADMIN' && ![order.buyer_id,order.seller_id].includes(context.actor.id)) throw new AppError(403,'FORBIDDEN','无权查看他人的订单');
}
async function creditPenalty(tx: Tx, userId: string, eventKey: string, reason: string, orderId: string, now: Date): Promise<void> {
  const result = await tx.query(`INSERT INTO credit_events(id,user_id,event_key,delta,reason,business_id,created_at)
    VALUES($1,$2,$3,-20,$4,$5,$6) ON CONFLICT(event_key) DO NOTHING RETURNING id`, [randomUUID(),userId,eventKey,reason,orderId,now]);
  if (result.rowCount) await tx.query('UPDATE users SET credit_score=credit_score-20 WHERE id=$1', [userId]);
}
async function expireLocked(tx: Tx, order: OrderRow, now: Date): Promise<boolean> {
  if (order.kind !== 'FIXED' || order.status !== 'WAITING_PAYMENT' || order.expires_at > now) return false;
  const buyer = await userAccounts(tx,order.buyer_id);
  const escrow = await escrowAccount(tx,order.id);
  await transfer(tx,{eventId:`order:${order.id}:expire`,debit:escrow,credit:buyer.available,amountCents:money(order.amount_cents),businessType:'FIXED_EXPIRE_REFUND',businessId:order.id,now});
  await tx.query("UPDATE trade_orders SET status='EXPIRED_REFUNDED',version=version+1 WHERE id=$1", [order.id]);
  await creditPenalty(tx,order.buyer_id,`order:${order.id}:unpaid`,'UNPAID_TIMEOUT',order.id,now);
  return true;
}

export class FixedOrderService {
  constructor(private pool: Database, private config: Config, private clock: (tx: Tx) => Promise<Date> = businessNow) {}

  async create(context: Context, key: string, productId: string) {
    requireRole(context.actor,'BUYER');
    return transaction(this.pool,tx => idempotent(tx,`fixed:create:${context.actor.id}`,key,{productId},async () => {
      const product = (await tx.query('SELECT * FROM products WHERE id=$1 FOR UPDATE', [productId])).rows[0];
      if (!product) throw new AppError(404,'NOT_FOUND','商品不存在');
      if (product.seller_id === context.actor.id) throw new AppError(403,'SELF_PURCHASE','不能购买自己的商品');
      if (product.status !== 'ON_SALE' || product.sale_mode !== 'FIXED') throw new AppError(409,'PRODUCT_UNAVAILABLE','商品未通过审核、已售出或不是一口价');
      const now = await this.clock(tx);
      const existing = (await tx.query('SELECT * FROM trade_orders WHERE product_id=$1 AND status=ANY($2::text[]) FOR UPDATE', [productId,activeStates])).rows[0];
      if (existing && !await expireLocked(tx,existing,now)) throw new AppError(409,'PRODUCT_RESERVED','商品已被其他有效订单占用');
      const id = randomUUID();
      const immediate = this.config.paymentMode === 'IMMEDIATE_PAYMENT';
      const row = (await tx.query(`INSERT INTO trade_orders(id,product_id,buyer_id,seller_id,kind,status,payment_mode,amount_cents,expires_at,paid_at,created_at)
        VALUES($1,$2,$3,$4,'FIXED',$5,$6,$7,$8,$9,$10) RETURNING *`,
      [id,productId,context.actor.id,product.seller_id,immediate?'PAID_ESCROW':'WAITING_PAYMENT',this.config.paymentMode,product.price_cents,immediate?null:new Date(now.getTime()+30*60*1000),immediate?now:null,now])).rows[0];
      const buyer = await userAccounts(tx,context.actor.id,true);
      const ledgerId = await transfer(tx,{eventId:`order:${id}:reserve`,debit:buyer.available,credit:await escrowAccount(tx,id),amountCents:money(product.price_cents),businessType:'FIXED_ESCROW',businessId:id,now});
      await audit(tx,context,'FIXED_ORDER_CREATED',id,{ledgerId,paymentMode:this.config.paymentMode});
      return {order:orderView(row),ledgerId};
    }));
  }

  async action(context: Context, key: string, id: string, action: 'pay'|'ship'|'receive'|'cancel') {
    requireRole(context.actor, action==='ship'||action==='cancel'?'SELLER':'BUYER');
    const result = await transaction(this.pool,tx => idempotent(tx,`fixed:${action}:${context.actor.id}`,key,{id},async () => {
      const order = await lockOrder(tx,id);
      if (order.kind !== 'FIXED' && action==='pay') throw new AppError(409,'ORDER_KIND_MISMATCH','竞拍订单已付款托管');
      requireOwner(context.actor,action==='ship'||action==='cancel'?order.seller_id:order.buyer_id);
      const now = await this.clock(tx);
      if (await expireLocked(tx,order,now)) {
        await audit(tx,context,'FIXED_ORDER_EXPIRED_ON_ACCESS',id);
        const row = (await tx.query('SELECT * FROM trade_orders WHERE id=$1', [id])).rows[0];
        return {order:orderView(row),expired:true};
      }
      let ledgerId: string|undefined;
      if (action==='pay') {
        if (order.status !== 'WAITING_PAYMENT') throw new AppError(409,'INVALID_STATE_TRANSITION','订单不处于待付款确认状态');
        await tx.query("UPDATE trade_orders SET status='PAID_ESCROW',paid_at=$2,version=version+1 WHERE id=$1", [id,now]);
      } else if (action==='ship') {
        if (order.status !== 'PAID_ESCROW') throw new AppError(409,'INVALID_STATE_TRANSITION','只有已付款托管订单可以发货');
        await tx.query("UPDATE trade_orders SET status='SHIPPED',shipped_at=$2,version=version+1 WHERE id=$1", [id,now]);
      } else if (action==='receive') {
        if (order.status !== 'SHIPPED') throw new AppError(409,'INVALID_STATE_TRANSITION','只有已发货订单可以确认收货');
        const seller = await userAccounts(tx,order.seller_id);
        ledgerId = await transfer(tx,{eventId:`order:${id}:receive`,debit:await escrowAccount(tx,id),credit:seller.available,amountCents:money(order.amount_cents),businessType:'FIXED_RECEIVE',businessId:id,now});
        await tx.query("UPDATE trade_orders SET status='COMPLETED',completed_at=$2,version=version+1 WHERE id=$1", [id,now]);
        await tx.query("UPDATE products SET status='ENDED',version=version+1 WHERE id=$1", [order.product_id]);
      } else {
        // OPEN-07：演示提案只允许卖家在已付款、未发货时取消。
        if (order.status !== 'PAID_ESCROW') throw new AppError(409,'INVALID_STATE_TRANSITION','仅已付款且未发货订单可由卖家取消');
        const buyer = await userAccounts(tx,order.buyer_id);
        ledgerId = await transfer(tx,{eventId:`order:${id}:cancel`,debit:await escrowAccount(tx,id),credit:buyer.available,amountCents:money(order.amount_cents),businessType:'FIXED_SELLER_CANCEL',businessId:id,now});
        await tx.query("UPDATE trade_orders SET status='CANCELLED_REFUNDED',version=version+1 WHERE id=$1", [id]);
        await creditPenalty(tx,order.seller_id,`order:${id}:seller-cancel`,'SELLER_CANCEL',id,now);
      }
      const row = (await tx.query('SELECT * FROM trade_orders WHERE id=$1', [id])).rows[0];
      await audit(tx,context,`FIXED_ORDER_${action.toUpperCase()}`,id,{ledgerId});
      return {order:orderView(row),ledgerId,expired:false};
    }));
    // 到期退款必须先提交，再返回失败；在事务内抛错会错误地回滚退款。
    if (result.expired) throw new AppError(409,'ORDER_EXPIRED','订单已超时，款项已退回，商品已解锁');
    return result;
  }

  async expireOne(id: string): Promise<boolean> {
    return transaction(this.pool,async tx => {
      const order = await lockOrder(tx,id);
      return expireLocked(tx,order,await this.clock(tx));
    });
  }

  async get(context: Context, id: string) {
    return transaction(this.pool,async tx => {
      const order = await lockOrder(tx,id);
      mayRead(context,order);
      await expireLocked(tx,order,await this.clock(tx));
      return orderView((await tx.query('SELECT * FROM trade_orders WHERE id=$1', [id])).rows[0]);
    });
  }

  async list(context: Context, limit: number, offset: number) {
    const isAdmin = context.actor.role==='ADMIN';
    const rows = (await this.pool.query(`SELECT id FROM trade_orders WHERE ($1::boolean OR buyer_id=$2 OR seller_id=$2)
      ORDER BY created_at DESC,id LIMIT $3 OFFSET $4`, [isAdmin,context.actor.id,limit,offset])).rows;
    const orders = [];
    for (const row of rows) orders.push(await this.get(context,row.id));
    return {items:orders,limit,offset};
  }

  async expireBatch(triggerId: string, limit=100) {
    const runId = randomUUID();
    await this.pool.query("INSERT INTO job_runs(id,job_type,trigger_id,started_at) VALUES($1,'EXPIRE_FIXED_ORDERS',$2,clock_timestamp())", [runId,triggerId]);
    const ids = await transaction(this.pool,async tx => {
      const now = await this.clock(tx);
      return (await tx.query("SELECT id FROM trade_orders WHERE kind='FIXED' AND status='WAITING_PAYMENT' AND expires_at <= $1 ORDER BY expires_at,id LIMIT $2", [now,limit])).rows.map(row => row.id as string);
    });
    const result = {runId,scanned:ids.length,processed:0,skipped:0,failed:0,errors:[] as {orderId:string;code:string}[]};
    for (const id of ids) {
      try { if (await this.expireOne(id)) result.processed++; else result.skipped++; }
      catch (error) { result.failed++; result.errors.push({orderId:id,code:error instanceof AppError?error.code:'TRANSACTION_FAILED'}); }
    }
    await this.pool.query('UPDATE job_runs SET finished_at=clock_timestamp(),result_summary=$2 WHERE id=$1', [runId,JSON.stringify(result)]);
    return {...result,hasMore:ids.length===limit};
  }
}
