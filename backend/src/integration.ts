import type { FastifyInstance, FastifyRequest } from 'fastify';
import staticFiles from '@fastify/static';
import { resolve } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { type Database, transaction } from './db.js';
import { AppError, businessNow, requireRole, type Config, type Context } from './core.js';
import { authenticate } from './auth.js';
import { CatalogService, productInput } from './catalog.js';
import { CommerceService } from './commerce.js';
import { AuctionService, type Judge } from './auctions.js';
import { AssetService } from './storage.js';
import { FixedOrderService } from './orders.js';
import { walletSnapshot } from './wallet.js';
const uuid=z.uuid(),key=(r:FastifyRequest)=>String(r.headers['idempotency-key']??''),ctx=(r:FastifyRequest):Context=>({actor:r.actor!,requestId:r.id}),id=(r:FastifyRequest)=>uuid.parse((r.params as any).id);
const review=z.strictObject({decision:z.enum(['APPROVED','REJECTED']),reason:z.string().trim().max(2000).default('')});
export async function integrationRoutes(app:FastifyInstance,pool:Database,config:Config,judge?:Judge){
 const auth=async(r:FastifyRequest)=>{r.actor=await authenticate(pool,r.headers.authorization);},ok=(r:FastifyRequest,data:unknown)=>({code:'OK',message:'成功',data,requestId:r.id});
 const catalog=new CatalogService(pool),commerce=new CommerceService(pool),auctions=new AuctionService(pool,judge),assets=new AssetService(pool),orders=new FixedOrderService(pool,config);
 const maintenance=async(triggerId:string,limit=100)=>({fixed_orders:await orders.expireBatch(triggerId,limit),auctions:await auctions.settleBatch(triggerId,limit)});
 app.post('/api/products',{preHandler:auth},async(r,reply)=>reply.code(201).send(ok(r,await catalog.save(ctx(r),key(r),productInput.parse(r.body)))));
 app.post('/api/products/:id/submit',{preHandler:auth},async r=>{const b=z.strictObject({version:z.number().int().positive()}).parse(r.body);return ok(r,await catalog.submit(ctx(r),key(r),id(r),b.version));});
 app.post('/api/products/:id/review',{preHandler:auth},async r=>{const b=review.extend({version:z.number().int().positive()}).parse(r.body);return ok(r,await catalog.review(ctx(r),key(r),id(r),b.version,b.decision,b.reason));});
 app.get('/api/products/:id/history',{preHandler:auth},async r=>{
  const p=(await pool.query('SELECT * FROM products WHERE id=$1',[id(r)])).rows[0];if(!p)throw new AppError(404,'NOT_FOUND','商品不存在');if(p.seller_id!==r.actor!.id&&r.actor!.role!=='ADMIN')throw new AppError(403,'FORBIDDEN','无权查看历史草稿');
  return ok(r,{versions:(await pool.query('SELECT * FROM product_versions WHERE product_id=$1 ORDER BY version',[p.id])).rows,reviews:(await pool.query('SELECT * FROM product_reviews WHERE product_id=$1 ORDER BY version',[p.id])).rows});
 });
 app.post('/api/verifications',{preHandler:auth},async r=>{const b=z.strictObject({assetId:uuid}).parse(r.body);return ok(r,await catalog.verify(ctx(r),key(r),b.assetId));});
 app.post('/api/verifications/:id/review',{preHandler:auth},async r=>{const b=review.parse(r.body);return ok(r,await catalog.reviewVerification(ctx(r),key(r),id(r),b.decision,b.reason));});
 app.post('/api/withdrawals',{preHandler:auth},async r=>{const b=z.strictObject({grossCents:z.number().int().positive().max(1e12)}).parse(r.body);return ok(r,await commerce.withdraw(ctx(r),key(r),b.grossCents));});
 app.post('/api/orders/:id/rating',{preHandler:auth},async r=>{const b=z.strictObject({positive:z.boolean(),note:z.string().trim().max(1000).default('')}).parse(r.body);return ok(r,await commerce.rate(ctx(r),key(r),id(r),b.positive,b.note));});
 app.post('/api/orders/:id/dispute',{preHandler:auth},async r=>{const b=z.strictObject({note:z.string().trim().min(1).max(4000)}).parse(r.body);return ok(r,await commerce.statement(ctx(r),key(r),id(r),b.note));});
 app.post('/api/disputes/:id/resolve',{preHandler:auth},async r=>{const b=z.strictObject({decision:z.enum(['REFUND_BUYER','PARTIAL_REFUND','PAY_SELLER']),refundCents:z.number().int().min(0).max(1e12).default(0),reason:z.string().trim().min(1).max(4000)}).parse(r.body);return ok(r,await commerce.resolve(ctx(r),key(r),id(r),b.decision,b.refundCents,b.reason));});
 app.get('/api/orders',{preHandler:auth},async r=>ok(r,await orders.list(ctx(r),100,0)));
 for(const action of ['pay','ship','receive','cancel']as const)app.post(`/api/orders/:id/${action}`,{preHandler:auth},async r=>{z.strictObject({}).parse(r.body??{});return ok(r,await orders.action(ctx(r),key(r),id(r),action));});
 app.get('/api/auctions',async r=>ok(r,{items:(await pool.query(`SELECT a.*,p.title,p.seller_id FROM auctions a JOIN products p ON p.id=a.product_id WHERE p.status IN ('ON_SALE','ENDED') ORDER BY a.ends_at DESC LIMIT 100`)).rows}));
 app.post('/api/auctions/:id/bids',{preHandler:auth},async r=>{const b=z.strictObject({amountCents:z.number().int().positive().max(1e12)}).parse(r.body);return ok(r,await auctions.bid(ctx(r),key(r),id(r),b.amountCents));});
 app.post('/api/admin/maintenance',{preHandler:auth},async r=>{requireRole(r.actor!,'ADMIN');z.strictObject({}).parse(r.body??{});return ok(r,await maintenance(`admin:${r.id}`));});
 app.post('/internal/jobs/maintenance',async r=>{
  const token=String(r.headers['x-internal-token']??''),expected=config.internalJobToken;
  if(expected.length<24||token.length!==expected.length||!timingSafeEqual(Buffer.from(token),Buffer.from(expected)))throw new AppError(401,'INVALID_SERVICE_TOKEN','任务凭证无效');
  const b=z.strictObject({triggerId:z.string().min(1).max(128),limit:z.number().int().min(1).max(1000).default(100)}).parse(r.body);return ok(r,await maintenance(b.triggerId,b.limit));
 });
 app.post('/api/assets',{preHandler:auth},async r=>{const b=z.strictObject({purpose:z.enum(['PRODUCT','STUDENT_ID','DISPUTE']),mimeType:z.enum(['image/png','image/jpeg','image/webp']),sizeBytes:z.number().int().positive().max(10*1024*1024)}).parse(r.body);return ok(r,await assets.prepare(ctx(r),key(r),b));});
 app.post('/api/assets/:id/confirm',{preHandler:auth},async r=>{z.strictObject({}).parse(r.body??{});return ok(r,await assets.confirm(ctx(r),key(r),id(r)));});
 app.get('/api/assets/:id/download',async r=>{const actor=r.headers.authorization?await authenticate(pool,r.headers.authorization):undefined;return ok(r,await assets.download(id(r),actor));});
 for(const mime of ['image/png','image/jpeg','image/webp'])app.addContentTypeParser(mime,{parseAs:'buffer',bodyLimit:10*1024*1024},(_r,b,done)=>done(null,b));
 app.route({method:['GET','PUT'],url:'/api/local-assets/:id',bodyLimit:10*1024*1024,handler:async(r,reply)=>{
  const q=z.strictObject({expires:z.coerce.number().int(),signature:z.string()}).parse(r.query),result=await assets.local(r.method,id(r),q.expires,q.signature,r.body as Buffer);
  reply.header('Cache-Control','private, no-store');reply.header('X-Content-Type-Options','nosniff');return r.method==='GET'?reply.type(result.mime).send(result.data):reply.code(204).send();
 }});
 const filters=z.object({userId:uuid.optional(),word:z.string().max(100).optional(),start:z.iso.datetime({offset:true}).optional(),end:z.iso.datetime({offset:true}).optional(),offset:z.coerce.number().int().min(0).default(0)});
 async function logs(query:unknown,limit:number){const f=filters.parse(query);return(await pool.query(`SELECT l.*,u.login FROM interception_logs l JOIN users u ON u.id=l.user_id WHERE ($1::uuid IS NULL OR l.user_id=$1) AND ($2::text IS NULL OR l.matched_term=$2) AND ($3::timestamptz IS NULL OR l.created_at>=$3) AND ($4::timestamptz IS NULL OR l.created_at<$4) ORDER BY l.created_at,l.id LIMIT $5 OFFSET $6`,[f.userId??null,f.word||null,f.start??null,f.end??null,limit,f.offset])).rows;}
 app.get('/api/admin/interceptions',{preHandler:auth},async r=>{requireRole(r.actor!,'ADMIN');return ok(r,{items:await logs(r.query,100)});});
 app.get('/api/admin/interceptions.csv',{preHandler:auth},async(r,reply)=>{
  requireRole(r.actor!,'ADMIN');const rows=await logs(r.query,5001);if(rows.length>5000)throw new AppError(422,'EXPORT_TOO_LARGE','请缩小筛选范围，每次最多导出5000条');
  const cell=(v:unknown)=>{let s=String(v??'');if(/^[=+@\-\t\r]/.test(s))s="'"+s;return'"'+s.replaceAll('"','""')+'"';};
  const lines=[['记录ID','提交ID','用户','商品ID','命中词','时间'],...rows.map(x=>[x.id,x.submission_id,x.login,x.product_id,x.matched_term,x.created_at.toISOString()])];
  return reply.type('text/csv; charset=utf-8').header('Content-Disposition','attachment; filename="interceptions.csv"').send('\ufeff'+lines.map(l=>l.map(cell).join(',')).join('\r\n'));
 });
 app.post('/api/admin/terms',{preHandler:auth},async r=>{requireRole(r.actor!,'ADMIN');const b=z.strictObject({term:z.string().trim().min(1).max(100),enabled:z.boolean()}).parse(r.body);
  const {idempotent,audit}=await import('./core.js');return ok(r,await transaction(pool,tx=>idempotent(tx,`terms:${r.actor!.id}`,key(r),b,async()=>{await tx.query('INSERT INTO prohibited_terms VALUES(gen_random_uuid(),$1,$2) ON CONFLICT(term) DO UPDATE SET enabled=$2',[b.term,b.enabled]);await audit(tx,ctx(r),'TERM_CHANGED',b.term,b);return b;})));
 });
 app.get('/api/state',{preHandler:auth},async r=>{
  const actor=r.actor!,admin=actor.role==='ADMIN';
  await orders.list(ctx(r),100,0); // 访问补偿与既有订单接口采用同一到期逻辑。
  return ok(r,await transaction(pool,async tx=>{
   await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');const now=await businessNow(tx);
   const products=(await tx.query(`SELECT p.*,u.display_name AS seller_name,COALESCE((SELECT jsonb_agg(asset_id) FROM product_assets WHERE product_id=p.id),'[]') AS asset_ids,EXISTS(SELECT 1 FROM trade_orders o WHERE o.product_id=p.id AND o.status IN ('WAITING_PAYMENT','PAID_ESCROW','SHIPPED','DISPUTED')) AS reserved FROM products p JOIN users u ON u.id=p.seller_id WHERE p.status IN ('ON_SALE','ENDED') OR p.seller_id=$1 OR $2 ORDER BY p.created_at DESC,p.id LIMIT 500`,[actor.id,admin])).rows;
   const os=(await tx.query('SELECT o.*,p.title,r.positive AS rating FROM trade_orders o JOIN products p ON p.id=o.product_id LEFT JOIN ratings r ON r.order_id=o.id WHERE $1 OR o.buyer_id=$2 OR o.seller_id=$2 ORDER BY o.created_at DESC LIMIT 100',[admin,actor.id])).rows;
   const disputes=(await tx.query(`SELECT d.*,o.amount_cents,o.buyer_id,o.seller_id,p.title,COALESCE((SELECT jsonb_agg(s ORDER BY s.created_at,s.id) FROM dispute_statements s WHERE s.dispute_id=d.id),'[]') AS statements FROM disputes d JOIN trade_orders o ON o.id=d.order_id JOIN products p ON p.id=o.product_id WHERE $1 OR o.buyer_id=$2 OR o.seller_id=$2 ORDER BY d.created_at DESC LIMIT 100`,[admin,actor.id])).rows;
   const entries=admin?[]:(await tx.query(`SELECT l.*,d.account_type AS debit_type,c.account_type AS credit_type,(d.owner_type='USER' AND d.owner_id=$1) AS outgoing,(c.owner_type='USER' AND c.owner_id=$1) AS incoming FROM ledger_entries l JOIN wallet_accounts d ON d.id=l.debit_account_id JOIN wallet_accounts c ON c.id=l.credit_account_id WHERE (d.owner_type='USER' AND d.owner_id=$1) OR (c.owner_type='USER' AND c.owner_id=$1) ORDER BY l.created_at DESC,l.id LIMIT 100`,[actor.id])).rows;
   return{user:actor,now:now.toISOString(),demoClockEnabled:config.enableDemoClock,paymentMode:config.paymentMode,judgeSource:auctions.judge.source,assetStorage:assets.mode,products,orders:os,disputes,entries,
    wallet:admin?null:await walletSnapshot(tx,actor.id),auctions:(await tx.query('SELECT * FROM auctions ORDER BY ends_at DESC LIMIT 100')).rows,
    bids:(await tx.query('SELECT * FROM bids WHERE bidder_id=$1 ORDER BY created_at DESC LIMIT 100',[actor.id])).rows,
    decisions:(await tx.query('SELECT d.*,p.title FROM cloud_decisions d JOIN auctions a ON a.id=d.auction_id JOIN products p ON p.id=a.product_id WHERE $1 OR d.bidder_id=$2 ORDER BY d.created_at DESC,d.id LIMIT 100',[admin,actor.id])).rows,
    verifications:(await tx.query('SELECT * FROM seller_verifications WHERE $1 OR seller_id=$2 ORDER BY created_at DESC,id',[admin,actor.id])).rows,
    withdrawals:admin?[]:(await tx.query('SELECT * FROM withdrawals WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100',[actor.id])).rows,
    terms:admin?(await tx.query('SELECT * FROM prohibited_terms ORDER BY term')).rows:[],jobs:admin?(await tx.query('SELECT * FROM job_runs ORDER BY started_at DESC LIMIT 20')).rows:[],
    users:admin?(await tx.query('SELECT id,login,display_name,role,credit_score FROM users ORDER BY login')).rows:[]};
  }));
 });
 await app.register(staticFiles,{root:resolve('frontend'),prefix:'/'});
 return{maintenance};
}
