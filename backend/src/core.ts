import { createHash, randomUUID } from 'node:crypto';
import type { Tx } from './db.js';

export type Role = 'BUYER' | 'SELLER' | 'ADMIN';
export interface Actor { id: string; login: string; displayName: string; role: Role; creditScore: number }
export interface Context { actor: Actor; requestId: string }
export type PaymentMode = 'ESCROW_CONFIRM' | 'IMMEDIATE_PAYMENT';
export interface Config {
  paymentMode: PaymentMode;
  enableDemoClock: boolean;
  internalJobToken: string;
  corsOrigin: string;
}
export class AppError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
export function requireRole(actor: Actor, ...roles: Role[]): void {
  if (!roles.includes(actor.role)) throw new AppError(403, 'FORBIDDEN', '当前角色无权执行此操作');
}
export function requireOwner(actor: Actor, ownerId: string): void {
  if (actor.id !== ownerId) throw new AppError(403, 'FORBIDDEN', '无权操作他人的资源');
}
export function money(value: unknown): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0 || n > 9_000_000_000_000) throw new AppError(422, 'INVALID_AMOUNT', '金额必须是范围内的整数分');
  return n;
}
export function positiveMoney(value: unknown): number {
  const n = money(value);
  if (!n) throw new AppError(422, 'INVALID_AMOUNT', '金额必须大于零');
  return n;
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a],[b]) => a.localeCompare(b)).map(([k,v]) => [k,canonical(v)]));
  return value;
}
export function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex'); }

export async function idempotent<T>(tx: Tx, scope: string, key: string, input: unknown, work: () => Promise<T>): Promise<T> {
  if (!/^[\x21-\x7e]{1,128}$/.test(key)) throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', '请提供 1–128 位可见 ASCII 字符的 Idempotency-Key');
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`request:${scope}:${key}`]);
  const requestHash = digest(input);
  const prior = (await tx.query('SELECT * FROM idempotency_records WHERE scope=$1 AND key=$2', [scope,key])).rows[0];
  if (prior) {
    if (prior.request_hash !== requestHash) throw new AppError(409, 'IDEMPOTENCY_CONFLICT', '同一幂等键不能用于不同请求');
    return prior.result_json as T;
  }
  const result = await work();
  await tx.query('INSERT INTO idempotency_records(scope,key,request_hash,result_json) VALUES($1,$2,$3,$4)', [scope,key,requestHash,JSON.stringify(result)]);
  return result;
}
export async function audit(tx: Tx, context: Context, action: string, resourceId: string, detail: unknown = {}): Promise<void> {
  await tx.query('INSERT INTO audit_logs(id,actor_id,action,resource_id,request_id,detail) VALUES($1,$2,$3,$4,$5,$6)', [randomUUID(),context.actor.id,action,resourceId,context.requestId,JSON.stringify(detail)]);
}
export async function businessNow(tx: Tx): Promise<Date> {
  const row = (await tx.query("SELECT clock_timestamp() + offset_ms * interval '1 millisecond' AS now FROM business_clock WHERE id=1 FOR SHARE")).rows[0];
  return row.now as Date;
}
export function readConfig(): Config {
  const mode = process.env.FIXED_PAYMENT_MODE ?? 'ESCROW_CONFIRM';
  if (!['ESCROW_CONFIRM','IMMEDIATE_PAYMENT'].includes(mode)) throw new Error('FIXED_PAYMENT_MODE 无效');
  return {
    paymentMode: mode as PaymentMode,
    enableDemoClock: process.env.NODE_ENV !== 'production' && process.env.ENABLE_DEMO_CLOCK === 'true',
    internalJobToken: process.env.INTERNAL_JOB_TOKEN ?? '',
    corsOrigin: process.env.CORS_ORIGIN ?? 'http://localhost:5173',
  };
}
