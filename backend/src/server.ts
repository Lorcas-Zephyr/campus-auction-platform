import { Pool } from './db.js';
import { readConfig } from './core.js';
import { AuctionService } from './auctions.js';
import { FixedOrderService } from './orders.js';
import { buildApp } from './app.js';

if (!process.env.DATABASE_URL) throw new Error('缺少 DATABASE_URL，请先复制 .env.example 并完成迁移');
const pool=new Pool({connectionString:process.env.DATABASE_URL,max:10,connectionTimeoutMillis:5000});
const app=await buildApp(pool,readConfig(),true);
const auctionJobs=new AuctionService(pool),fixedJobs=new FixedOrderService(pool,readConfig());
let jobRunning=false;
const timer=setInterval(async()=>{if(jobRunning)return;jobRunning=true;try{const trigger=`local-compensation:${Date.now()}`;await fixedJobs.expireBatch(trigger);await auctionJobs.settleBatch(trigger);}catch(error){app.log.error({err:error},'compensation job failed');}finally{jobRunning=false;}},60000);timer.unref();
let closing=false;
async function close() {
  if (closing) return;
  closing=true;
  clearInterval(timer);
  await app.close();
  await pool.end();
}
process.once('SIGINT',() => { void close(); });
process.once('SIGTERM',() => { void close(); });
try { await app.listen({host:process.env.HOST ?? '127.0.0.1',port:Number(process.env.PORT ?? 3000)}); }
catch (error) { app.log.error(error);await close();process.exitCode=1; }
