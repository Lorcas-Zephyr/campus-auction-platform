import { randomUUID } from 'node:crypto';
import type { Database, Tx } from './db.js';
import { transaction } from './db.js';
import { AppError, audit, businessNow, idempotent, money, positiveMoney, requireRole, type Context } from './core.js';
import { rechargeSchema } from './contracts.js';

type Owner = 'USER'|'ORDER'|'SYSTEM';
type AccountType = 'AVAILABLE'|'FROZEN'|'PLATFORM_ESCROW'|'SYSTEM_ISSUANCE'|'WITHDRAWAL_NET'|'PLATFORM_FEE';
export async function account(tx: Tx, owner: Owner, ownerId: string, type: AccountType): Promise<string> {
  await tx.query(`INSERT INTO wallet_accounts(id,owner_type,owner_id,account_type) VALUES($1,$2,$3,$4)
    ON CONFLICT(owner_type,owner_id,account_type) DO NOTHING`, [randomUUID(),owner,ownerId,type]);
  return (await tx.query('SELECT id FROM wallet_accounts WHERE owner_type=$1 AND owner_id=$2 AND account_type=$3', [owner,ownerId,type])).rows[0].id;
}
export async function userAccounts(tx: Tx, userId: string, requireActive=false): Promise<{ available: string; frozen: string }> {
  const user = (await tx.query("SELECT role,status FROM users WHERE id=$1", [userId])).rows[0];
  if (!user || (requireActive && user.status !== 'ACTIVE') || user.role === 'ADMIN') throw new AppError(403,'FORBIDDEN','只有有效学生账户可以参与资金操作');
  return { available: await account(tx,'USER',userId,'AVAILABLE'), frozen: await account(tx,'USER',userId,'FROZEN') };
}
export async function escrowAccount(tx: Tx, orderId: string): Promise<string> {
  return account(tx,'ORDER',orderId,'PLATFORM_ESCROW');
}
export async function lockAccounts(tx: Tx, accountIds: string[]): Promise<void> {
  await tx.query('SELECT id FROM wallet_accounts WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [[...new Set(accountIds)].sort()]);
}
export interface Transfer {
  eventId: string; debit: string; credit: string; amountCents: number; businessType: string; businessId: string; now: Date;
}
export async function transfer(tx: Tx, input: Transfer): Promise<string> {
  positiveMoney(input.amountCents);
  if (input.debit === input.credit) throw new AppError(422,'INVALID_TRANSFER','借贷账户必须不同');
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`ledger:${input.eventId}`]);
  const prior = (await tx.query('SELECT * FROM ledger_entries WHERE event_id=$1', [input.eventId])).rows[0];
  if (prior) {
    if (prior.debit_account_id !== input.debit || prior.credit_account_id !== input.credit || money(prior.amount_cents) !== input.amountCents || prior.business_type !== input.businessType || prior.business_id !== input.businessId)
      throw new AppError(409,'IDEMPOTENCY_CONFLICT','账务事件号已被不同转账使用');
    return prior.id;
  }
  const id = randomUUID();
  // 余额变更由 INSERT 触发器完成；任何后续状态写入失败都会随事务一起回滚。
  await tx.query(`INSERT INTO ledger_entries(id,event_id,debit_account_id,credit_account_id,amount_cents,business_type,business_id,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [id,input.eventId,input.debit,input.credit,input.amountCents,input.businessType,input.businessId,input.now]);
  return id;
}

export interface HoldInput { holdId: string; auctionId: string; userId: string; amountCents: number; now: Date }
// C 必须先锁 auction，并在同一事务内锁全体账户、冻结新价、释放旧价和更新竞价版本。
export async function freeze(tx: Tx, input: HoldInput): Promise<void> {
  positiveMoney(input.amountCents);
  const auction = (await tx.query(`SELECT a.*,p.seller_id FROM auctions a JOIN products p ON p.id=a.product_id WHERE a.id=$1 FOR UPDATE OF a`, [input.auctionId])).rows[0];
  if (!auction) throw new AppError(404,'NOT_FOUND','拍卖不存在');
  if (auction.seller_id === input.userId) throw new AppError(403,'SELF_PURCHASE','不能为自己的商品出价');
  if (auction.status !== 'ACTIVE' || auction.ends_at <= input.now) throw new AppError(409,'AUCTION_CLOSED','拍卖已结束');
  const user = (await tx.query('SELECT role FROM users WHERE id=$1', [input.userId])).rows[0];
  if (user?.role !== 'BUYER') throw new AppError(403,'FORBIDDEN','只有买家可以出价');
  const existing = (await tx.query('SELECT * FROM fund_holds WHERE id=$1 FOR UPDATE', [input.holdId])).rows[0];
  if (existing) {
    if (existing.auction_id !== input.auctionId || existing.user_id !== input.userId || money(existing.amount_cents) !== input.amountCents)
      throw new AppError(409,'IDEMPOTENCY_CONFLICT','冻结标识已用于另一笔出价');
    return;
  }
  const accounts = await userAccounts(tx,input.userId,true);
  await transfer(tx,{ eventId:`hold:${input.holdId}:freeze`,debit:accounts.available,credit:accounts.frozen,amountCents:input.amountCents,businessType:'BID_FREEZE',businessId:input.holdId,now:input.now });
  await tx.query("INSERT INTO fund_holds(id,auction_id,user_id,amount_cents,status,created_at) VALUES($1,$2,$3,$4,'ACTIVE',$5)", [input.holdId,input.auctionId,input.userId,input.amountCents,input.now]);
}
export async function release(tx: Tx, holdId: string, now: Date): Promise<void> {
  const hold = (await tx.query('SELECT * FROM fund_holds WHERE id=$1 FOR UPDATE', [holdId])).rows[0];
  if (!hold) throw new AppError(404,'NOT_FOUND','冻结记录不存在');
  if (hold.status === 'RELEASED') return;
  if (hold.status !== 'ACTIVE') throw new AppError(409,'INVALID_STATE_TRANSITION','资金已转入订单托管，不能再次解冻');
  const accounts = await userAccounts(tx,hold.user_id);
  await transfer(tx,{ eventId:`hold:${holdId}:release`,debit:accounts.frozen,credit:accounts.available,amountCents:money(hold.amount_cents),businessType:'BID_RELEASE',businessId:holdId,now });
  await tx.query("UPDATE fund_holds SET status='RELEASED' WHERE id=$1", [holdId]);
}
export async function escrowHold(tx: Tx, holdId: string, orderId: string, now: Date): Promise<void> {
  const hold = (await tx.query('SELECT * FROM fund_holds WHERE id=$1 FOR UPDATE', [holdId])).rows[0];
  const order = (await tx.query('SELECT * FROM trade_orders WHERE id=$1 FOR UPDATE', [orderId])).rows[0];
  if (!hold || !order) throw new AppError(404,'NOT_FOUND','冻结记录或订单不存在');
  if (hold.status === 'ESCROWED' && hold.order_id === orderId) return;
  if (hold.status !== 'ACTIVE' || order.kind !== 'AUCTION' || order.status !== 'PAID_ESCROW' || order.buyer_id !== hold.user_id || money(order.amount_cents) !== money(hold.amount_cents))
    throw new AppError(409,'INVALID_STATE_TRANSITION','冻结记录与竞拍订单不匹配');
  const auction = (await tx.query('SELECT product_id FROM auctions WHERE id=$1', [hold.auction_id])).rows[0];
  if (auction.product_id !== order.product_id) throw new AppError(409,'HOLD_ORDER_MISMATCH','冻结资金不能用于其他拍卖');
  const accounts = await userAccounts(tx,hold.user_id);
  await transfer(tx,{ eventId:`hold:${holdId}:escrow`,debit:accounts.frozen,credit:await escrowAccount(tx,orderId),amountCents:money(hold.amount_cents),businessType:'AUCTION_ESCROW',businessId:orderId,now });
  await tx.query("UPDATE fund_holds SET status='ESCROWED',order_id=$2 WHERE id=$1", [holdId,orderId]);
}

export async function walletSnapshot(tx: Tx, userId: string) {
  const rows = (await tx.query("SELECT account_type,balance_cents FROM wallet_accounts WHERE owner_type='USER' AND owner_id=$1", [userId])).rows;
  const escrow = (await tx.query(`SELECT COALESCE(sum(w.balance_cents),0) AS cents FROM trade_orders o
    JOIN wallet_accounts w ON w.owner_type='ORDER' AND w.owner_id=o.id::text AND w.account_type='PLATFORM_ESCROW' WHERE o.buyer_id=$1`, [userId])).rows[0];
  return { availableCents:money(rows.find(row => row.account_type === 'AVAILABLE')?.balance_cents ?? 0), frozenCents:money(rows.find(row => row.account_type === 'FROZEN')?.balance_cents ?? 0), escrowCents:money(escrow.cents) };
}

export async function rechargeWallet(pool: Database, context: Context, key: string, amountCents: number) {
  requireRole(context.actor,'BUYER','SELLER');
  const input=rechargeSchema.parse({amountCents});
  return transaction(pool,tx => idempotent(tx,`recharge:${context.actor.id}`,key,input,async () => {
    const user=await userAccounts(tx,context.actor.id,true);
    await lockAccounts(tx,[user.available]);
    const balance=(await tx.query('SELECT balance_cents FROM wallet_accounts WHERE id=$1',[user.available])).rows[0];
    if (money(balance.balance_cents)+amountCents>9_000_000_000_000) throw new AppError(422,'WALLET_LIMIT','钱包余额已达上限');
    const id=randomUUID(),source=randomUUID(),now=await businessNow(tx);
    // 每笔模拟充值独立记录发行额，再通过原有账本入账；重试随幂等记录一起重放。
    await tx.query(`INSERT INTO wallet_accounts(id,owner_type,owner_id,account_type,opening_cents,balance_cents)
      VALUES($1,'SYSTEM',$2,'SYSTEM_ISSUANCE',$3,$3)`,[source,`recharge:${id}`,amountCents]);
    const ledgerId=await transfer(tx,{eventId:`recharge:${id}`,debit:source,credit:user.available,amountCents,businessType:'SIMULATED_RECHARGE',businessId:id,now});
    await audit(tx,context,'WALLET_RECHARGED',id,{amountCents,simulation:true});
    return {id,ledgerId,amountCents,status:'COMPLETED',simulation:true,createdAt:now.toISOString(),wallet:await walletSnapshot(tx,context.actor.id)};
  }));
}

export async function reconcile(pool: Database) {
  return transaction(pool,async tx => {
    // 一致性快照避免对账横跨一笔并发交易的提交点。
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const rows = (await tx.query(`SELECT w.*, w.opening_cents + COALESCE(c.cents,0) - COALESCE(d.cents,0) AS expected_cents
      FROM wallet_accounts w
      LEFT JOIN (SELECT credit_account_id AS id,sum(amount_cents) AS cents FROM ledger_entries GROUP BY credit_account_id) c ON c.id=w.id
      LEFT JOIN (SELECT debit_account_id AS id,sum(amount_cents) AS cents FROM ledger_entries GROUP BY debit_account_id) d ON d.id=w.id ORDER BY w.id`)).rows;
    const issues: { type: string; id: string; expectedCents?: string; actualCents?: string }[] = [];
    let balance = 0n, opening = 0n;
    for (const row of rows) {
      balance += BigInt(row.balance_cents); opening += BigInt(row.opening_cents);
      if (BigInt(row.balance_cents) !== BigInt(row.expected_cents)) issues.push({type:'LEDGER_BALANCE_MISMATCH',id:row.id,expectedCents:String(row.expected_cents),actualCents:String(row.balance_cents)});
    }
    if (balance !== opening) issues.push({type:'SUPPLY_MISMATCH',id:'system',expectedCents:String(opening),actualCents:String(balance)});
    const holds = (await tx.query(`SELECT u.id,COALESCE(w.balance_cents,0) AS actual,
      COALESCE((SELECT sum(amount_cents) FROM fund_holds h WHERE h.user_id=u.id AND h.status='ACTIVE'),0) AS expected
      FROM users u LEFT JOIN wallet_accounts w ON w.owner_type='USER' AND w.owner_id=u.id::text AND w.account_type='FROZEN'`)).rows;
    for (const row of holds) if (BigInt(row.actual) !== BigInt(row.expected)) issues.push({type:'HOLD_MISMATCH',id:row.id,expectedCents:String(row.expected),actualCents:String(row.actual)});
    const orders = (await tx.query(`SELECT o.id,COALESCE(w.balance_cents,0) AS actual,
      CASE WHEN o.status IN ('WAITING_PAYMENT','PAID_ESCROW','SHIPPED','DISPUTED') THEN o.amount_cents ELSE 0 END AS expected
      FROM trade_orders o LEFT JOIN wallet_accounts w ON w.owner_type='ORDER' AND w.owner_id=o.id::text AND w.account_type='PLATFORM_ESCROW'`)).rows;
    for (const row of orders) if (BigInt(row.actual) !== BigInt(row.expected)) issues.push({type:'ORDER_ESCROW_MISMATCH',id:row.id,expectedCents:String(row.expected),actualCents:String(row.actual)});
    const orphanEscrows = (await tx.query(`SELECT w.id,w.balance_cents FROM wallet_accounts w LEFT JOIN trade_orders o ON w.owner_id=o.id::text
      WHERE w.owner_type='ORDER' AND o.id IS NULL`)).rows;
    for (const row of orphanEscrows) issues.push({type:'ORPHAN_ESCROW',id:row.id,actualCents:String(row.balance_cents)});
    return { ok:issues.length===0, accountCount:rows.length, ledgerEntryCount:Number((await tx.query('SELECT count(*) FROM ledger_entries')).rows[0].count), totalBalanceCents:balance.toString(), totalOpeningCents:opening.toString(), issues };
  });
}
