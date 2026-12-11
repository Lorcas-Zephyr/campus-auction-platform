import EmbeddedPostgres from 'embedded-postgres';
import {mkdtemp, rm, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {createServer} from 'node:http';
import {Pool, migrate} from '../../backend/src/db.js';
import {seedDemo} from '../../backend/src/seed.js';
import {buildApp} from '../../backend/src/app.js';
import {readConfig} from '../../backend/src/core.js';

const dir=await mkdtemp(join(tmpdir(),'campus-acceptance-'));
const postgres=new EmbeddedPostgres({databaseDir:join(dir,'data'),user:'acceptance',password:'isolated_local_demo',port:55441,persistent:false,onLog:()=>{},onError:()=>{},postgresFlags:['-h','127.0.0.1']});
await postgres.initialise();await postgres.start();
const pool=new Pool({connectionString:'postgres://acceptance:isolated_local_demo@127.0.0.1:55441/postgres',max:10});
process.env.NODE_ENV='development';process.env.BID_JUDGE_MODE='LOCAL_TEST';process.env.ASSET_STORAGE='LOCAL_TEST';process.env.LOCAL_ASSET_DIR=join(dir,'assets');process.env.ENABLE_DEMO_CLOCK='true';process.env.CORS_ORIGIN='*';
await migrate(pool);await seedDemo(pool,true);
await pool.query("UPDATE business_clock SET offset_ms=round(EXTRACT(epoch FROM ('2026-12-11T03:50:00Z'::timestamptz-clock_timestamp()))*1000),version=version+1 WHERE id=1");
await pool.query("UPDATE auctions SET ends_at='2026-12-11T04:00:00Z' WHERE id='30000000-0000-4000-8000-000000000001'");
const app=await buildApp(pool,readConfig());await app.listen({host:'127.0.0.1',port:3012});
const companion=createServer(async(req,res)=>{
 if(req.method==='POST'&&req.url?.startsWith('/evidence/')){
  const name=req.url.slice('/evidence/'.length);if(!/^[A-Za-z0-9_-]+\.json$/.test(name)){res.writeHead(400);res.end();return;}
  const chunks=[];for await(const chunk of req)chunks.push(chunk);const data=Buffer.concat(chunks);if(data.length>2e6){res.writeHead(413);res.end();return;}
  JSON.parse(data.toString());await writeFile(resolve('output/verification-20261211',name),data);res.writeHead(200,{'Content-Type':'application/json'});res.end('{"saved":true}');return;
 }
 try{const name=req.url==='/results.json'?'browser-results.json':'control.html';const data=await readFile(resolve('output/verification-20261211',name));res.writeHead(200,{'Content-Type':name.endsWith('.json')?'application/json':'text/html; charset=utf-8','Cache-Control':'no-store'});res.end(data);}catch{res.writeHead(404);res.end('Not found');}
});companion.listen(3013,'127.0.0.1');
let closed=false;async function close(){if(closed)return;closed=true;companion.close();await app.close();await pool.end();await postgres.stop();await rm(dir,{recursive:true,force:true});process.exit(0);}
process.once('SIGINT',()=>void close());process.once('SIGTERM',()=>void close());
console.log('独立验收站点 http://127.0.0.1:3012；课程验收面板 http://127.0.0.1:3013；判定及存储 LOCAL_TEST。');
