import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { type Database, type Tx, transaction } from './db.js';
import { AppError, audit, businessNow, digest, idempotent, requireOwner, requireRole, type Context } from './core.js';
import { requirePublicationEligibility } from './auth.js';
export const productInput = z.strictObject({
 id:z.uuid().optional(), version:z.number().int().positive().optional(), title:z.string().trim().min(1).max(80),
 description:z.string().trim().min(1).max(2000), category:z.enum(['数码','图书','生活','日用品','运动','其他']),
 saleMode:z.enum(['FIXED','AUCTION']), priceCents:z.number().int().min(1).max(1e12),
 incrementCents:z.number().int().positive().max(1e12).optional(), endsAt:z.iso.datetime({offset:true}).optional(),
 assetIds:z.array(z.uuid()).max(6).default([]),
}).superRefine((v,c)=>{ if(v.saleMode==='AUCTION'&&(!v.incrementCents||!v.endsAt)) c.addIssue({code:'custom',message:'竞拍需要加价幅度与截止时间'}); });
export async function lockProduct(tx:Tx,id:string) {
 const row=(await tx.query('SELECT * FROM products WHERE id=$1 FOR UPDATE',[id])).rows[0];
 if(!row)throw new AppError(404,'NOT_FOUND','商品不存在');return row;
}
export class CatalogService {
 constructor(private pool:Database){}
 async save(c:Context,key:string,input:z.infer<typeof productInput>) {
  requireRole(c.actor,'SELLER');
  return transaction(this.pool,tx=>idempotent(tx,`product:save:${c.actor.id}`,key,input,async()=>{
   const now=await businessNow(tx),id=input.id??randomUUID();let version=1;
   if(input.saleMode==='AUCTION' && new Date(input.endsAt!)<=now)throw new AppError(422,'INVALID_END','截止时间须晚于业务时间');
   if(input.id){ const old=await lockProduct(tx,id);requireOwner(c.actor,old.seller_id);
    if(!['DRAFT','REJECTED'].includes(old.status))throw new AppError(409,'INVALID_STATE_TRANSITION','只能编辑草稿或被驳回商品');
    if(old.version!==input.version)throw new AppError(409,'VERSION_CONFLICT','商品已修改，请刷新');version=old.version+1;
   }
   for(const asset of input.assetIds){const f=(await tx.query("SELECT * FROM file_assets WHERE id=$1 FOR SHARE",[asset])).rows[0];
    if(!f||f.owner_id!==c.actor.id||f.business_type!=='PRODUCT'||f.status!=='READY'||![id,c.actor.id].includes(f.business_id))throw new AppError(403,'INVALID_ASSET','商品图片未完成上传或不属于此商品');
   }
   if(input.id)await tx.query(`UPDATE products SET title=$2,description=$3,category=$4,sale_mode=$5,price_cents=$6,status='DRAFT',version=$7,review_reason=NULL,auction_increment_cents=$8,auction_ends_at=$9 WHERE id=$1`,[id,input.title,input.description,input.category,input.saleMode,input.priceCents,version,input.incrementCents??null,input.endsAt??null]);
   else await tx.query(`INSERT INTO products(id,seller_id,title,description,category,sale_mode,price_cents,status,version,auction_increment_cents,auction_ends_at) VALUES($1,$2,$3,$4,$5,$6,$7,'DRAFT',$8,$9,$10)`,[id,c.actor.id,input.title,input.description,input.category,input.saleMode,input.priceCents,version,input.incrementCents??null,input.endsAt??null]);
   await tx.query('DELETE FROM product_assets WHERE product_id=$1',[id]);
   for(const asset of input.assetIds){await tx.query('INSERT INTO product_assets VALUES($1,$2)',[id,asset]);await tx.query('UPDATE file_assets SET business_id=$2 WHERE id=$1',[asset,id]);}
   const snapshot=(await tx.query('SELECT * FROM products WHERE id=$1',[id])).rows[0];
   await tx.query('INSERT INTO product_versions(product_id,version,snapshot) VALUES($1,$2,$3)',[id,version,JSON.stringify({...snapshot,assetIds:input.assetIds})]);
   await audit(tx,c,'PRODUCT_SAVED',id,{version});return {id,version,status:'DRAFT'};
  }));
 }
 async submit(c:Context,key:string,id:string,version:number){
  requireRole(c.actor,'SELLER');return transaction(this.pool,tx=>idempotent(tx,`product:submit:${c.actor.id}`,key,{id,version},async()=>{
   const p=await lockProduct(tx,id);requireOwner(c.actor,p.seller_id);await requirePublicationEligibility(tx,c.actor);
   if(p.version!==version)throw new AppError(409,'VERSION_CONFLICT','商品版本已变化');
   if(p.status!=='DRAFT')throw new AppError(409,'INVALID_STATE_TRANSITION','只能提交草稿');
   const norm=(s:string)=>s.normalize('NFKC').toLocaleLowerCase('und');const text=norm(p.title+'\n'+p.description);
   const hits=(await tx.query('SELECT term FROM prohibited_terms WHERE enabled ORDER BY term')).rows.filter(r=>text.includes(norm(r.term))).map(r=>r.term);
   const submissionId=randomUUID(),now=await businessNow(tx);
   for(const term of hits)await tx.query('INSERT INTO interception_logs(id,submission_id,user_id,product_id,submitted_text_hash,matched_term,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)',[randomUUID(),submissionId,c.actor.id,id,digest(text),term,now]);
   if(!hits.length)await tx.query("UPDATE products SET status='PENDING_REVIEW' WHERE id=$1",[id]);
   await audit(tx,c,hits.length?'PRODUCT_INTERCEPTED':'PRODUCT_SUBMITTED',id,{version,submissionId,hits});
   return {allowed:!hits.length,hits,submissionId,status:hits.length?'DRAFT':'PENDING_REVIEW'};
  }));
 }
 async review(c:Context,key:string,id:string,version:number,decision:'APPROVED'|'REJECTED',reason:string){
  requireRole(c.actor,'ADMIN');return transaction(this.pool,tx=>idempotent(tx,`product:review:${c.actor.id}`,key,{id,version,decision,reason},async()=>{
   const p=await lockProduct(tx,id);if(p.seller_id===c.actor.id)throw new AppError(403,'SELF_REVIEW','不能审核自己的商品');
   if(p.status!=='PENDING_REVIEW'||p.version!==version)throw new AppError(409,'VERSION_CONFLICT','商品状态或版本已变化');
   if(decision==='REJECTED'&&!reason.trim())throw new AppError(422,'REASON_REQUIRED','驳回需要填写理由');
   const now=await businessNow(tx);
   if(decision==='APPROVED'){
    const user=(await tx.query('SELECT * FROM users WHERE id=$1 FOR SHARE',[p.seller_id])).rows[0];
    await requirePublicationEligibility(tx,{...c.actor,id:p.seller_id,role:'SELLER',creditScore:user.credit_score});
    if(p.sale_mode==='AUCTION'){
     if(!p.auction_ends_at||p.auction_ends_at<=now)throw new AppError(422,'INVALID_END','竞拍截止时间已过，请驳回修改');
     await tx.query("INSERT INTO auctions(id,product_id,starting_cents,increment_cents,current_bid_cents,ends_at,status) VALUES($1,$2,$3,$4,$3,$5,'ACTIVE')",[randomUUID(),id,p.price_cents,p.auction_increment_cents,p.auction_ends_at]);
    }
   }
   await tx.query('INSERT INTO product_reviews(id,product_id,reviewer_id,version,decision,reason,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)',[randomUUID(),id,c.actor.id,version,decision,reason,now]);
   const status=decision==='APPROVED'?'ON_SALE':'REJECTED';await tx.query('UPDATE products SET status=$2,review_reason=$3 WHERE id=$1',[id,status,reason]);await audit(tx,c,'PRODUCT_REVIEWED',id,{decision,version,reason});return {id,status};
  }));
 }
 async verify(c:Context,key:string,assetId:string){requireRole(c.actor,'SELLER');return transaction(this.pool,tx=>idempotent(tx,`verification:${c.actor.id}`,key,{assetId},async()=>{
  const f=(await tx.query('SELECT * FROM file_assets WHERE id=$1 FOR SHARE',[assetId])).rows[0];
  if(!f||f.owner_id!==c.actor.id||f.business_type!=='STUDENT_ID'||f.status!=='READY')throw new AppError(403,'INVALID_ASSET','请选择已完成上传的本人学生证');
  await tx.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[c.actor.id]);
  if((await tx.query("SELECT id FROM seller_verifications WHERE seller_id=$1 AND status='PENDING'",[c.actor.id])).rowCount)throw new AppError(409,'ALREADY_PENDING','已有待审核证件');
  const id=randomUUID();await tx.query("INSERT INTO seller_verifications(id,seller_id,asset_id,status) VALUES($1,$2,$3,'PENDING')",[id,c.actor.id,assetId]);await audit(tx,c,'VERIFICATION_SUBMITTED',id);return{id};
 }));}
 async reviewVerification(c:Context,key:string,id:string,decision:'APPROVED'|'REJECTED',reason:string){requireRole(c.actor,'ADMIN');return transaction(this.pool,tx=>idempotent(tx,`verification:review:${c.actor.id}`,key,{id,decision,reason},async()=>{
  const v=(await tx.query('SELECT * FROM seller_verifications WHERE id=$1 FOR UPDATE',[id])).rows[0];if(!v)throw new AppError(404,'NOT_FOUND','证件申请不存在');
  if(v.seller_id===c.actor.id)throw new AppError(403,'SELF_REVIEW','不能审核自己');if(v.status!=='PENDING')throw new AppError(409,'INVALID_STATE_TRANSITION','此申请已审核');
  if(decision==='REJECTED'&&!reason.trim())throw new AppError(422,'REASON_REQUIRED','请填写驳回理由');
  await tx.query('UPDATE seller_verifications SET status=$2,reviewer_id=$3,reason=$4,reviewed_at=$5 WHERE id=$1',[id,decision,c.actor.id,reason,await businessNow(tx)]);await audit(tx,c,'VERIFICATION_REVIEWED',id,{decision,reason});return{id,status:decision};
 }));}
}
