import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Database } from './db.js';
import { transaction } from './db.js';
import { authenticate, hashPassword, login, logout, register } from './auth.js';
import { AppError, audit, businessNow, idempotent, money, requireRole, type Actor, type Config, type Context } from './core.js';
import { FixedOrderService } from './orders.js';
import { rechargeWallet, reconcile, walletSnapshot } from './wallet.js';
import { clockSchema, createOrderSchema, credentialsSchema, idSchema, orderStates, pageSchema, paymentModes, productStates, rechargeSchema, registerSchema, roles } from './contracts.js';
import { integrationRoutes } from './integration.js';
import type { Judge } from './auctions.js';
import { openapi } from './openapi.js';

declare module 'fastify' { interface FastifyRequest { actor?: Actor } }
const context = (request: FastifyRequest): Context => ({actor:request.actor!,requestId:request.id});
const key = (request: FastifyRequest) => typeof request.headers['idempotency-key']==='string'?request.headers['idempotency-key']:'';
function resourceId(request: FastifyRequest): string { return idSchema.parse((request.params as {id:string}).id); }
function serviceTokenMatches(expected: string, incoming: unknown): boolean {
  if (expected.length<24 || typeof incoming !== 'string') return false;
  const a=Buffer.from(expected), b=Buffer.from(incoming);
  return a.length===b.length && timingSafeEqual(a,b);
}
function productView(row: Record<string,any>) {
  return {id:row.id,sellerId:row.seller_id,title:row.title,description:row.description,category:row.category,saleMode:row.sale_mode,
    priceCents:money(row.price_cents),status:row.status,version:row.version,reserved:row.reserved,assetIds:row.asset_ids??[],sellerName:row.seller_name};
}

export async function buildApp(pool: Database, config: Config, logger=false, judge?: Judge): Promise<FastifyInstance> {
  const app=Fastify({logger,bodyLimit:64*1024,genReqId:() => randomUUID(),requestIdHeader:false});
  const orders=new FixedOrderService(pool,config);
  await app.register(cors,{origin:config.corsOrigin,allowedHeaders:['Content-Type','Authorization','Idempotency-Key'],exposedHeaders:['X-Request-Id']});
  app.decorateRequest('actor',undefined);
  app.addHook('onRequest',async (request,reply) => { reply.header('X-Request-Id',request.id); });
  const auth = async (request: FastifyRequest) => { request.actor=await authenticate(pool,request.headers.authorization); };
  const response = (request: FastifyRequest,data: unknown) => ({code:'OK',message:'成功',data,requestId:request.id});

  app.setErrorHandler(async (error,request,reply) => {
    let status=500, code='INTERNAL_ERROR', message='服务暂时不可用，请凭请求 ID 联系维护者';
    if (error instanceof AppError) { status=error.status;code=error.code;message=error.message; }
    else if (error instanceof z.ZodError) { status=422;code='VALIDATION_ERROR';message=error.issues.map(issue => `${issue.path.join('.') || '请求'}: ${issue.message}`).join('；'); }
    else {
      const pgError=error as {code?:string;statusCode?:number};
      if (pgError.code==='P0002') { status=422;code='INSUFFICIENT_FUNDS';message='可用余额不足'; }
      else if (pgError.code==='23505') { status=409;code='RESOURCE_CONFLICT';message='登录名、商品占用或唯一业务记录已存在'; }
      else if (pgError.code==='23503') { status=409;code='REFERENCE_CONFLICT';message='关联数据不存在或已变化'; }
      else if (pgError.code==='40P01'||pgError.code==='40001') { status=409;code='CONCURRENT_UPDATE';message='并发状态已变化，请使用原幂等键重试'; }
      else if (pgError.statusCode && pgError.statusCode>=400 && pgError.statusCode<500) { status=pgError.statusCode;code='INVALID_REQUEST';message='请求格式错误或请求体过大'; }
    }
    if (status===500) request.log.error({err:error,requestId:request.id},'request failed');
    if (request.actor && (status===403 || code==='INVALID_STATE_TRANSITION')) {
      await transaction(pool,tx => audit(tx,context(request),'REQUEST_REJECTED',request.routeOptions.url ?? request.url,{code})).catch(e => request.log.error({err:e},'audit failed'));
    }
    return reply.code(status).send({code,message,data:null,requestId:request.id});
  });
  app.setNotFoundHandler(async (request,reply) => reply.code(404).send({code:'NOT_FOUND',message:'接口不存在',data:null,requestId:request.id}));
  app.get('/health',async request => { await pool.query('SELECT 1');return response(request,{status:'ready'}); });
  app.get('/api/openapi.json',async () => openapi);
  app.get('/api/contract',async request => response(request,{roles,orderStates,productStates,paymentModes,paymentMode:config.paymentMode,moneyUnit:'CNY_CENT',openDecisions:['OPEN-01','OPEN-03','OPEN-07','OPEN-10']}));

  app.post('/api/auth/register',async (request,reply) => {
    const input=registerSchema.parse(request.body);
    const passwordHash=await hashPassword(input.password);
    const user=await transaction(pool,tx => idempotent(tx,'auth:register',key(request),input,() => register(tx,{...input,passwordHash})));
    return reply.code(201).send(response(request,{user}));
  });
  app.post('/api/auth/login',async request => { const input=credentialsSchema.parse(request.body);return response(request,await login(pool,input.login,input.password)); });
  app.post('/api/auth/logout',{preHandler:auth},async request => { await logout(pool,request.headers.authorization!);return response(request,{}); });
  app.get('/api/auth/me',{preHandler:auth},async request => response(request,{user:request.actor}));

  app.get('/api/products',async request => {
    const page=pageSchema.parse(request.query);
    return response(request,await transaction(pool,async tx => {
      const now=await businessNow(tx);
      const rows=(await tx.query(`SELECT p.*,u.display_name AS seller_name,COALESCE((SELECT jsonb_agg(asset_id) FROM product_assets WHERE product_id=p.id),'[]') AS asset_ids,EXISTS(SELECT 1 FROM trade_orders o WHERE o.product_id=p.id
        AND (o.status IN ('PAID_ESCROW','SHIPPED','DISPUTED') OR (o.status='WAITING_PAYMENT' AND o.expires_at>$1))) AS reserved
        FROM products p JOIN users u ON u.id=p.seller_id WHERE p.status IN ('ON_SALE','ENDED') ORDER BY p.created_at DESC,p.id LIMIT $2 OFFSET $3`, [now,page.limit,page.offset])).rows;
      return {items:rows.map(productView),...page};
    }));
  });
  app.get('/api/products/:id',async request => {
    const id=resourceId(request);
    return response(request,await transaction(pool,async tx => {
      const now=await businessNow(tx);
      const row=(await tx.query(`SELECT p.*,u.display_name AS seller_name,COALESCE((SELECT jsonb_agg(asset_id) FROM product_assets WHERE product_id=p.id),'[]') AS asset_ids,EXISTS(SELECT 1 FROM trade_orders o WHERE o.product_id=p.id
        AND (o.status IN ('PAID_ESCROW','SHIPPED','DISPUTED') OR (o.status='WAITING_PAYMENT' AND o.expires_at>$2))) AS reserved FROM products p JOIN users u ON u.id=p.seller_id WHERE p.id=$1`, [id,now])).rows[0];
      if (!row || !['ON_SALE','ENDED'].includes(row.status)) throw new AppError(404,'NOT_FOUND','商品不存在或尚未公开');
      return productView(row);
    }));
  });
  app.get('/api/wallet',{preHandler:auth},async request => {
    requireRole(request.actor!,'BUYER','SELLER');
    return response(request,await transaction(pool,async tx => { await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');return walletSnapshot(tx,request.actor!.id); }));
  });
  app.get('/api/wallet/entries',{preHandler:auth},async request => {
    requireRole(request.actor!,'BUYER','SELLER');
    const page=pageSchema.parse(request.query);
    const rows=(await pool.query(`SELECT l.* FROM ledger_entries l WHERE EXISTS(SELECT 1 FROM wallet_accounts w
      WHERE w.owner_type='USER' AND w.owner_id=$1 AND w.id IN (l.debit_account_id,l.credit_account_id))
      ORDER BY l.created_at DESC,l.id LIMIT $2 OFFSET $3`, [request.actor!.id,page.limit,page.offset])).rows;
    return response(request,{items:rows.map(row => ({id:row.id,eventId:row.event_id,amountCents:money(row.amount_cents),businessType:row.business_type,businessId:row.business_id,createdAt:row.created_at.toISOString()})),...page});
  });
  app.post('/api/wallet/recharges',{preHandler:auth},async (request,reply) => {
    const {amountCents}=rechargeSchema.parse(request.body);
    return reply.code(201).send(response(request,await rechargeWallet(pool,context(request),key(request),amountCents)));
  });
  app.post('/api/fixed-orders',{preHandler:auth},async (request,reply) => {
    const {productId}=createOrderSchema.parse(request.body);
    return reply.code(201).send(response(request,await orders.create(context(request),key(request),productId)));
  });
  app.get('/api/fixed-orders',{preHandler:auth},async request => { const page=pageSchema.parse(request.query);return response(request,await orders.list(context(request),page.limit,page.offset)); });
  app.get('/api/fixed-orders/:id',{preHandler:auth},async request => response(request,await orders.get(context(request),resourceId(request))));
  for (const action of ['pay','ship','receive','cancel'] as const) {
    app.post(`/api/fixed-orders/:id/${action}`,{preHandler:auth},async request => {
      z.strictObject({}).parse(request.body ?? {});
      return response(request,await orders.action(context(request),key(request),resourceId(request),action));
    });
  }
  app.get('/api/clock',async request => response(request,await transaction(pool,async tx => ({now:(await businessNow(tx)).toISOString(),demoClockEnabled:config.enableDemoClock}))));
  app.post('/api/admin/clock',{preHandler:auth},async request => {
    requireRole(request.actor!,'ADMIN');
    if (!config.enableDemoClock) throw new AppError(403,'DEMO_CLOCK_DISABLED','此环境未启用模拟时间调整');
    const input=clockSchema.parse(request.body);
    return response(request,await transaction(pool,tx => idempotent(tx,`clock:${request.actor!.id}`,key(request),input,async () => {
      const old=(await tx.query('SELECT offset_ms FROM business_clock WHERE id=1 FOR UPDATE')).rows[0];
      await tx.query("UPDATE business_clock SET offset_ms=round(EXTRACT(epoch FROM ($1::timestamptz-clock_timestamp()))*1000),version=version+1 WHERE id=1", [input.now]);
      await audit(tx,context(request),'CLOCK_CHANGED','business-clock',{previousOffsetMs:old.offset_ms,now:input.now});
      return {now:(await businessNow(tx)).toISOString()};
    })));
  });
  app.get('/api/admin/escrow',{preHandler:auth},async request => {
    requireRole(request.actor!,'ADMIN');
    const page=pageSchema.parse(request.query);
    return response(request,await transaction(pool,async tx => {
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const total=(await tx.query("SELECT COALESCE(sum(balance_cents),0) AS cents FROM wallet_accounts WHERE account_type='PLATFORM_ESCROW'")).rows[0];
      const rows=(await tx.query(`SELECT o.id,o.buyer_id,o.seller_id,o.status,w.balance_cents FROM trade_orders o
        JOIN wallet_accounts w ON w.owner_type='ORDER' AND w.owner_id=o.id::text AND w.account_type='PLATFORM_ESCROW'
        WHERE w.balance_cents>0 ORDER BY o.created_at,o.id LIMIT $1 OFFSET $2`, [page.limit,page.offset])).rows;
      return {totalCents:money(total.cents),items:rows.map(row => ({orderId:row.id,buyerId:row.buyer_id,sellerId:row.seller_id,status:row.status,escrowCents:money(row.balance_cents)})),...page};
    }));
  });
  app.get('/api/admin/reconciliation',{preHandler:auth},async request => { requireRole(request.actor!,'ADMIN');return response(request,await reconcile(pool)); });
  app.post('/internal/jobs/expire-fixed-orders',async request => {
    if (!serviceTokenMatches(config.internalJobToken,request.headers['x-internal-token'])) throw new AppError(401,'INVALID_SERVICE_TOKEN','内部任务凭证无效或未配置');
    const input=z.strictObject({triggerId:z.string().min(1).max(128),limit:z.number().int().min(1).max(1000).default(100)}).parse(request.body);
    return response(request,await orders.expireBatch(input.triggerId,input.limit));
  });
  await integrationRoutes(app,pool,config,judge);
  await app.ready();
  return app;
}
