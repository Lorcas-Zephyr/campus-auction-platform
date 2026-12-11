import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import type { Database, Tx } from './db.js';
import { transaction } from './db.js';
import { AppError, requireRole, type Actor, type Role } from './core.js';
import { userAccounts } from './wallet.js';

function derive(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve,reject) => scrypt(password,salt,64,(error,key) => error ? reject(error) : resolve(key)));
}
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  return `scrypt:${salt}:${(await derive(password,salt)).toString('hex')}`;
}
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const [scheme,salt,key] = encoded.split(':');
  if (scheme !== 'scrypt' || !salt || !key || key.length !== 128) return false;
  return timingSafeEqual(await derive(password,salt),Buffer.from(key,'hex'));
}
export function actorFrom(row: Record<string,unknown>): Actor {
  return { id: String(row.id), login: String(row.login), displayName: String(row.display_name), role: row.role as Role, creditScore: Number(row.credit_score) };
}
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

export async function register(tx: Tx, input: { login: string; passwordHash: string; displayName: string; role: 'BUYER'|'SELLER' }): Promise<Actor> {
  const id = randomUUID();
  const row = (await tx.query(`INSERT INTO users(id,login,display_name,password_hash,role)
    VALUES($1,$2,$3,$4,$5) RETURNING *`, [id,input.login,input.displayName,input.passwordHash,input.role])).rows[0];
  await userAccounts(tx,id);
  return actorFrom(row);
}
export async function login(pool: Database, loginName: string, password: string): Promise<{ token: string; expiresAt: string; user: Actor }> {
  const user = (await pool.query('SELECT * FROM users WHERE login=$1', [loginName])).rows[0];
  const dummy = `scrypt:00000000000000000000000000000000:${'0'.repeat(128)}`;
  const valid = await verifyPassword(password,user?.password_hash ?? dummy);
  if (!user || !valid || user.status !== 'ACTIVE') throw new AppError(401,'INVALID_CREDENTIALS','用户名或密码错误，或账号已停用');
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now()+12*60*60*1000).toISOString();
  await transaction(pool,async tx => {
    // 会话有效期按真实时间计算，演示调时不会延长登录凭证有效期。
    await tx.query('DELETE FROM sessions WHERE expires_at <= clock_timestamp()');
    await tx.query('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,$3)', [tokenHash(token),user.id,expiresAt]);
  });
  return { token,expiresAt,user:actorFrom(user) };
}
export async function authenticate(pool: Database, authorization?: string): Promise<Actor> {
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization ?? '');
  if (!match?.[1]) throw new AppError(401,'UNAUTHENTICATED','请先登录');
  const user = (await pool.query(`SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=$1 AND s.expires_at>clock_timestamp() AND u.status='ACTIVE'`, [tokenHash(match[1])])).rows[0];
  if (!user) throw new AppError(401,'UNAUTHENTICATED','登录已失效，请重新登录');
  return actorFrom(user);
}
export async function logout(pool: Database, authorization: string): Promise<void> {
  await pool.query('DELETE FROM sessions WHERE token_hash=$1', [tokenHash(authorization.slice(7))]);
}

export async function authorizeFile(tx: Tx, actor: Actor, fileId: string): Promise<Record<string,unknown>> {
  const file = (await tx.query('SELECT * FROM file_assets WHERE id=$1', [fileId])).rows[0];
  if (!file) throw new AppError(404,'NOT_FOUND','文件不存在');
  if (file.owner_id === actor.id || actor.role === 'ADMIN') return file;
  if (file.business_type === 'PRODUCT') {
    const product = (await tx.query("SELECT id FROM products WHERE id=$1 AND status IN ('ON_SALE','ENDED')", [file.business_id])).rows[0];
    if (product) return file;
  }
  throw new AppError(403,'FORBIDDEN','无权访问此文件');
}

// B 的商品提交服务在同一事务内调用；信用与证件状态从数据库读取。
export async function requirePublicationEligibility(tx: Tx, actor: Actor): Promise<void> {
  requireRole(actor,'SELLER');
  const user=(await tx.query('SELECT status,role,credit_score FROM users WHERE id=$1 FOR SHARE',[actor.id])).rows[0];
  if (!user || user.status!=='ACTIVE' || user.role!=='SELLER') throw new AppError(403,'FORBIDDEN','只有有效卖家可提交商品');
  if (user.credit_score<60) throw new AppError(403,'CREDIT_TOO_LOW','信用分低于60，不能发布新商品');
  const verification=(await tx.query("SELECT id FROM seller_verifications WHERE seller_id=$1 AND status='APPROVED' LIMIT 1",[actor.id])).rows[0];
  if (!verification) throw new AppError(403,'VERIFICATION_REQUIRED','学生证审核通过后才可发布商品');
}
