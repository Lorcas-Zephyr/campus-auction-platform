import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';
import { type Database, transaction } from './db.js';
import { AppError, audit, idempotent, requireRole, type Context, type Actor } from './core.js';
const require=createRequire(import.meta.url);
export class AssetService {
 readonly mode=process.env.ASSET_STORAGE??'UNCONFIGURED';
 private secret=process.env.ASSET_SIGNING_SECRET??randomBytes(32).toString('hex');
 private root=resolve(process.env.LOCAL_ASSET_DIR??'.local/assets');
 private obs:any;
 constructor(private pool:Database){
  if(this.mode==='LOCAL_TEST'&&process.env.NODE_ENV==='production')throw new Error('生产环境必须使用 OBS');
  if(this.mode==='OBS'){
   if(!process.env.OBS_BUCKET||!process.env.OBS_ENDPOINT?.startsWith('https://')||!process.env.OBS_ACCESS_KEY||!process.env.OBS_SECRET_KEY)throw new Error('OBS 配置不完整');
   const ObsClient=require('esdk-obs-nodejs');this.obs=new ObsClient({access_key_id:process.env.OBS_ACCESS_KEY,secret_access_key:process.env.OBS_SECRET_KEY,security_token:process.env.OBS_SECURITY_TOKEN,server:process.env.OBS_ENDPOINT,signature:'obs',timeout:10000});
  }
 }
 private sign(method:string,id:string,ttl:number){const expiry=Math.floor(Date.now()/1000)+ttl;const sig=createHmac('sha256',this.secret).update(`${method}:${id}:${expiry}`).digest('hex');return{url:`/api/local-assets/${id}?expires=${expiry}&signature=${sig}`,expiresAt:new Date(expiry*1000).toISOString()};}
 private obsSign(method:string,key:string,ttl:number,mime?:string,size?:number){
  const Headers:any={};if(mime)Headers['Content-Type']=mime;if(size)Headers['Content-Length']=String(size);
  const signed=this.obs.createSignedUrlSync({Method:method,Bucket:process.env.OBS_BUCKET,Key:key,Expires:ttl,Headers});
  return{url:signed.SignedUrl,headers:mime?{'Content-Type':mime}:{},expiresAt:new Date(Date.now()+ttl*1000).toISOString()};
 }
 async prepare(c:Context,key:string,input:{purpose:'PRODUCT'|'STUDENT_ID'|'DISPUTE';mimeType:string;sizeBytes:number}){
  requireRole(c.actor,'SELLER','BUYER');if(this.mode!=='OBS'&&this.mode!=='LOCAL_TEST')throw new AppError(503,'STORAGE_CONFIG','尚未配置华为云 OBS');
  if(input.purpose==='STUDENT_ID'||input.purpose==='PRODUCT')requireRole(c.actor,'SELLER');
  if(!['image/png','image/jpeg','image/webp'].includes(input.mimeType)||!Number.isInteger(input.sizeBytes)||input.sizeBytes<1||input.sizeBytes>10*1024*1024)throw new AppError(422,'INVALID_FILE','仅支持10MB以内的PNG/JPEG/WebP图片');
  const result=await transaction(this.pool,tx=>idempotent(tx,`asset:prepare:${c.actor.id}`,key,input,async()=>{
   const id=randomUUID(),stage=`staging/${c.actor.id}/${id}`,final=`assets/${c.actor.id}/${id}/${randomUUID()}`;
   await tx.query("INSERT INTO file_assets(id,owner_id,business_type,business_id,object_key,mime_type,size_bytes,status,staging_key,storage) VALUES($1,$2,$3,$2,$4,$5,$6,'PENDING',$7,$8)",[id,c.actor.id,input.purpose,final,input.mimeType,input.sizeBytes,stage,this.mode]);await audit(tx,c,'ASSET_PREPARED',id,{purpose:input.purpose});return{id,stage};
  }));
  const signed=this.mode==='OBS'?this.obsSign('PUT',result.stage,120,input.mimeType,input.sizeBytes):this.sign('PUT',result.id,120);
  return{id:result.id,method:'PUT',...signed,headers:{'Content-Type':input.mimeType},source:this.mode};
 }
 private async obsCall(method:string,input:any){const r=await this.obs[method]({Bucket:process.env.OBS_BUCKET,...input});if(!r||r.CommonMsg.Status>=300)throw new AppError(502,'OBS_FAILURE','OBS对象操作失败');return r.InterfaceResult;}
 async confirm(c:Context,key:string,id:string){return transaction(this.pool,tx=>idempotent(tx,`asset:confirm:${c.actor.id}`,key,{id},async()=>{
  const f=(await tx.query('SELECT * FROM file_assets WHERE id=$1 FOR UPDATE',[id])).rows[0];if(!f||f.owner_id!==c.actor.id)throw new AppError(403,'FORBIDDEN','无权确认此文件');if(f.status==='READY')return{id,status:'READY'};
  let etag='local';
  if(f.storage==='OBS'){
   const meta=await this.obsCall('getObjectMetadata',{Key:f.staging_key});
   if(Number(meta.ContentLength)!==Number(f.size_bytes)||meta.ContentType?.split(';')[0]!==f.mime_type)throw new AppError(422,'FILE_MISMATCH','上传文件类型或大小不符');
   // SDK 默认把对象解码为 UTF-8，PNG/JPEG 的二进制头会被损坏，必须读取原始流。
   const sample=await this.obsCall('getObject',{Key:f.staging_key,Range:'bytes=0-15',SaveAsStream:true});
   const chunks:Buffer[]=[];let sampleSize=0;
   for await(const chunk of sample.Content){const bytes=Buffer.from(chunk);sampleSize+=bytes.length;if(sampleSize>16)throw new AppError(502,'OBS_RANGE','OBS未按范围返回图片头');chunks.push(bytes);}
   this.checkMagic(Buffer.concat(chunks),f.mime_type);
   // OBS SDK URL-encodes header values. Quoted HTTP ETags would become %22...
   // and fail the copy precondition, so pass the opaque tag without its quotes.
   const match=String(meta.ETag).replace(/^"|"$/g,'');
   const copied=await this.obsCall('copyObject',{Key:f.object_key,CopySource:`${process.env.OBS_BUCKET}/${f.staging_key}`,CopySourceIfMatch:match});etag=copied.ETag;
   const final=await this.obsCall('getObjectMetadata',{Key:f.object_key});if(Number(final.ContentLength)!==Number(f.size_bytes)||final.ETag!==meta.ETag)throw new AppError(422,'FILE_CHANGED','上传期间文件变化，请重新上传');
  }else if(f.storage==='LOCAL_TEST'){
   const data=await readFile(join(this.root,f.id+'.staging')).catch(()=>{throw new AppError(422,'UPLOAD_MISSING','请先上传文件');});
   if(data.length!==Number(f.size_bytes))throw new AppError(422,'FILE_MISMATCH','文件大小不符');this.checkMagic(data,f.mime_type);await copyFile(join(this.root,f.id+'.staging'),join(this.root,f.id+'.ready'));
  }else throw new AppError(503,'STORAGE_CONFIG','文件存储配置无效');
  await tx.query("UPDATE file_assets SET status='READY',etag=$2 WHERE id=$1",[id,etag]);await audit(tx,c,'ASSET_CONFIRMED',id);return{id,status:'READY'};
 }));}
 private checkMagic(data:Buffer,mime:string){const valid=mime==='image/png'?data.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')):mime==='image/jpeg'?data[0]===255&&data[1]===216&&data[2]===255:data.subarray(0,4).toString()==='RIFF'&&data.subarray(8,12).toString()==='WEBP';if(!valid)throw new AppError(422,'INVALID_IMAGE','图片文件内容与类型不符');}
 async download(id:string,actor?:Actor){
  const f=(await this.pool.query('SELECT * FROM file_assets WHERE id=$1',[id])).rows[0];if(!f||f.status!=='READY')throw new AppError(404,'NOT_FOUND','文件不存在或尚未就绪');
  const publicProduct=f.business_type==='PRODUCT'&&(await this.pool.query("SELECT 1 FROM product_assets a JOIN products p ON p.id=a.product_id WHERE a.asset_id=$1 AND p.status IN ('ON_SALE','ENDED')",[id])).rowCount;
  if(!publicProduct&&(!actor||(actor.id!==f.owner_id&&actor.role!=='ADMIN')))throw new AppError(403,'FORBIDDEN','无权访问此文件');
  if(f.storage==='OBS')return{...this.obsSign('GET',f.object_key,60),source:'OBS'};
  if(f.storage==='LOCAL_TEST')return{...this.sign('GET',id,60),source:'LOCAL_TEST'};throw new AppError(503,'STORAGE_CONFIG','此历史文件没有可下载对象');
 }
 async local(method:string,id:string,expires:number,signature:string,body?:Buffer){
  if(this.mode!=='LOCAL_TEST')throw new AppError(404,'NOT_FOUND','路径不存在');
  const expected=createHmac('sha256',this.secret).update(`${method}:${id}:${expires}`).digest('hex');
  if(!Number.isSafeInteger(expires)||expires<=Math.floor(Date.now()/1000)||!/^[a-f0-9]{64}$/.test(signature)||!timingSafeEqual(Buffer.from(signature),Buffer.from(expected)))throw new AppError(403,'SIGNATURE_EXPIRED','签名无效或已过期');
  return transaction(this.pool,async tx=>{
   const f=(await tx.query('SELECT * FROM file_assets WHERE id=$1 FOR UPDATE',[id])).rows[0];if(!f||f.storage!=='LOCAL_TEST')throw new AppError(404,'NOT_FOUND','文件不存在');
   if(method==='PUT'){if(f.status!=='PENDING')throw new AppError(409,'ASSET_IMMUTABLE','已确认的文件不可覆盖');if(!body||body.length!==Number(f.size_bytes))throw new AppError(422,'FILE_MISMATCH','文件大小不符');this.checkMagic(body,f.mime_type);await mkdir(this.root,{recursive:true});await writeFile(join(this.root,id+'.staging'),body);return{mime:f.mime_type};}
   if(f.status!=='READY')throw new AppError(404,'NOT_FOUND','文件未就绪');return{data:await readFile(join(this.root,id+'.ready')),mime:f.mime_type};
  });
 }
}
