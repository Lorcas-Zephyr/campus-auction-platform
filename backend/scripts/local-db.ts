import { mkdir, access } from 'node:fs/promises';
import { resolve } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';

if (typeof process.getuid==='function' && process.getuid()===0) throw new Error('请用普通用户运行本地开发数据库');
const url=new URL(process.env.DATABASE_URL ?? 'postgres://campus:campus_local_only@127.0.0.1:55432/campus');
if (!['127.0.0.1','localhost'].includes(url.hostname)) throw new Error('db:local 仅启动回环地址的开发数据库');
const dbName=decodeURIComponent(url.pathname.slice(1));
if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(dbName)) throw new Error('本地数据库名称必须由字母、数字、下划线构成');
const directory=resolve('.local/postgres');
await mkdir(directory,{recursive:true});
const postgres=new EmbeddedPostgres({databaseDir:directory,user:decodeURIComponent(url.username),password:decodeURIComponent(url.password),port:Number(url.port || 5432),persistent:true,postgresFlags:['-h','127.0.0.1'],onLog:() => {},onError:message => console.error(message)});
try { await access(resolve(directory,'PG_VERSION')); } catch { await postgres.initialise(); }
await postgres.start();
const client=postgres.getPgClient('postgres','127.0.0.1');
try {
  await client.connect();
  if (!(await client.query('SELECT 1 FROM pg_database WHERE datname=$1',[dbName])).rowCount) await client.query(`CREATE DATABASE "${dbName}"`);
} catch (error) { await postgres.stop();throw error; }
finally { await client.end(); }
console.log(`本地 PostgreSQL 已就绪：127.0.0.1:${url.port || 5432}/${dbName}；Ctrl+C 停止，数据保存在 .local/postgres`);
// PostgreSQL 子进程保持本终端运行，由 embedded-postgres 的退出钩子在 Ctrl+C 时停止。
