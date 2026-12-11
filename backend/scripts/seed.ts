import { Pool } from '../src/db.js';
import { seedDemo } from '../src/seed.js';
if (!process.env.DATABASE_URL) throw new Error('缺少 DATABASE_URL');
if (process.env.NODE_ENV==='production') throw new Error('生产环境不允许初始化演示账号');
const pool=new Pool({connectionString:process.env.DATABASE_URL});
try { console.log(JSON.stringify(await seedDemo(pool,process.env.ALLOW_DEMO_SEED==='true'),null,2)); }
finally { await pool.end(); }
