import { randomUUID } from 'node:crypto';
import type { Database } from './db.js';
import { transaction } from './db.js';
import { hashPassword } from './auth.js';
import { transfer, userAccounts } from './wallet.js';

export const demoIds = {
  buyer:'10000000-0000-4000-8000-000000000001',
  buyer2:'10000000-0000-4000-8000-000000000002',
  seller:'10000000-0000-4000-8000-000000000003',
  seller2:'10000000-0000-4000-8000-000000000004',
  admin:'10000000-0000-4000-8000-000000000005',
  fixedProduct:'20000000-0000-4000-8000-000000000001',
  fixedProduct2:'20000000-0000-4000-8000-000000000002',
  auctionProduct:'20000000-0000-4000-8000-000000000003',
  auction:'30000000-0000-4000-8000-000000000001',
};
export const demoPassword='CampusDemo!2026';

export async function seedDemo(pool: Database, enabled=false) {
  if (!enabled) throw new Error('写入演示账号和模拟资金需要显式启用 ALLOW_DEMO_SEED=true');
  const passwordHash=await hashPassword(demoPassword);
  return transaction(pool,async tx => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('campus:demo-seed',0))");
    const seeded=(await tx.query("SELECT id FROM wallet_accounts WHERE owner_type='SYSTEM' AND owner_id='demo-issuance-v1' AND account_type='SYSTEM_ISSUANCE'")).rows[0];
    if (seeded) return {created:false,ids:demoIds};
    if (Number((await tx.query('SELECT count(*) FROM users')).rows[0].count)>0) throw new Error('演示初始化只允许在空数据库执行，避免覆盖已有账号与余额');
    const students = [
      {id:demoIds.buyer,login:'buyer1',role:'BUYER',balance:30000},
      {id:demoIds.buyer2,login:'buyer2',role:'BUYER',balance:30000},
      {id:demoIds.seller,login:'seller1',role:'SELLER',balance:10000},
      {id:demoIds.seller2,login:'seller2',role:'SELLER',balance:10000},
    ];
    const now = new Date();
    await tx.query("INSERT INTO users(id,login,display_name,password_hash,role) VALUES($1,'admin','演示管理员',$2,'ADMIN')", [demoIds.admin,passwordHash]);
    const source=randomUUID();
    await tx.query("INSERT INTO wallet_accounts(id,owner_type,owner_id,account_type,opening_cents,balance_cents) VALUES($1,'SYSTEM','demo-issuance-v1','SYSTEM_ISSUANCE',1000000,1000000)", [source]);
    for (const user of students) {
      await tx.query('INSERT INTO users(id,login,display_name,password_hash,role) VALUES($1,$2,$2,$3,$4)', [user.id,user.login,passwordHash,user.role]);
      const accounts=await userAccounts(tx,user.id);
      await transfer(tx,{eventId:`seed:${user.id}`,debit:source,credit:accounts.available,amountCents:user.balance,businessType:'SEED_FUNDING',businessId:user.id,now});
      if (user.role==='SELLER') await tx.query("INSERT INTO seller_verifications(id,seller_id,status,reviewer_id,reason,reviewed_at) VALUES($1,$2,'APPROVED',$3,'仅为演示种子，非真实学生证核验',$4)", [randomUUID(),user.id,demoIds.admin,now]);
    }
    await tx.query(`INSERT INTO products(id,seller_id,title,description,category,sale_mode,price_cents,status) VALUES
      ($1,$4,'二手台灯','适合书桌使用的台灯，给晚间阅读添一点光。成色与取货方式可与卖家确认。','日用品','FIXED',10000,'ON_SALE'),
      ($2,$4,'二手显示器','学习、做作业多一块屏幕，型号和配件可联系卖家确认。','数码','FIXED',25000,'ON_SALE'),
      ($3,$4,'竞拍机械键盘','为书桌换一种手感。100元起拍，每次加价至少10元。','数码','AUCTION',10000,'ON_SALE')`,
    [demoIds.fixedProduct,demoIds.fixedProduct2,demoIds.auctionProduct,demoIds.seller]);
    await tx.query("INSERT INTO auctions(id,product_id,starting_cents,increment_cents,current_bid_cents,ends_at,status) VALUES($1,$2,10000,1000,10000,$3,'ACTIVE')", [demoIds.auction,demoIds.auctionProduct,new Date(now.getTime()+24*60*60*1000)]);
    for (const term of ['违禁甲','违禁乙']) await tx.query('INSERT INTO prohibited_terms(id,term) VALUES($1,$2)', [randomUUID(),term]);
    return {created:true,ids:demoIds};
  });
}
