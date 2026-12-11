import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Pool, migrate } from '../src/db.js';
import { seedDemo } from '../src/seed.js';
import { readConfig } from '../src/core.js';
import { buildApp } from '../src/app.js';

// 随机 schema 和专用图片目录，不重置当前演示库的用户、余额和订单。
if (!process.env.DATABASE_URL) throw new Error('先配置 DATABASE_URL 并启动数据库');
const schema='preview_'+randomUUID().replaceAll('-','');
const assetDir=resolve('.local/previews',schema);
const admin=new Pool({connectionString:process.env.DATABASE_URL,max:1});
const pool=new Pool({connectionString:process.env.DATABASE_URL,max:10,options:`-c search_path=${schema}`});
process.env.NODE_ENV='development';
process.env.BID_JUDGE_MODE='LOCAL_TEST';
process.env.ASSET_STORAGE='LOCAL_TEST';
process.env.LOCAL_ASSET_DIR=assetDir;
process.env.ENABLE_DEMO_CLOCK='true';
let app:Awaited<ReturnType<typeof buildApp>>|undefined;
let closing=false;
async function close() {
  if(closing)return;
  closing=true;
  try { await app?.close();await pool.end();await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await rm(assetDir,{recursive:true,force:true}); }
  finally { await admin.end(); }
}
process.once('SIGINT',()=>{void close();});
process.once('SIGTERM',()=>{void close();});
try {
  await admin.query(`CREATE SCHEMA ${schema}`);
  await mkdir(assetDir,{recursive:true});
  await migrate(pool);
  await seedDemo(pool,true);
  app=await buildApp(pool,readConfig());
  const port=Number(process.env.PREVIEW_PORT??3001);
  await app.listen({host:'127.0.0.1',port});
  console.log(`独立演示页面：http://127.0.0.1:${port}；Ctrl+C 后清理本次演示数据。云判定及存储使用 LOCAL_TEST。`);
}catch(error){await close();throw error;}
