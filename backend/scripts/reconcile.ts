import { Pool } from '../src/db.js';
import { reconcile } from '../src/wallet.js';
if (!process.env.DATABASE_URL) throw new Error('缺少 DATABASE_URL');
const pool=new Pool({connectionString:process.env.DATABASE_URL});
try {
  const result=await reconcile(pool);
  console.log(JSON.stringify(result,null,2));
  if (!result.ok) process.exitCode=1;
} finally { await pool.end(); }
