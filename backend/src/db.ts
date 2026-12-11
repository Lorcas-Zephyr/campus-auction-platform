import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import pg, { type PoolClient } from 'pg';

export const { Pool } = pg;
export type Database = pg.Pool;
export type Tx = PoolClient;

export async function transaction<T>(pool: Database, work: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await pool.connect();
  try {
    await tx.query('BEGIN');
    const result = await work(tx);
    await tx.query('COMMIT');
    return result;
  } catch (error) {
    await tx.query('ROLLBACK');
    throw error;
  } finally {
    tx.release();
  }
}

export async function migrate(pool: Database): Promise<void> {
  // 源文件和编译后的入口都从项目根目录读取同一份 SQL。
  const directory = fileURLToPath(new URL('../../backend/migrations/', import.meta.url));
  const fallback = fileURLToPath(new URL('../migrations/', import.meta.url));
  let root = directory;
  let files: string[];
  try { files = await readdir(root); } catch { root = fallback; files = await readdir(root); }
  await transaction(pool, async tx => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('campus:migrations',0))");
    await tx.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const name of files.filter(name => name.endsWith('.sql')).sort()) {
      const exists = await tx.query('SELECT 1 FROM schema_migrations WHERE name=$1', [name]);
      if (exists.rowCount) continue;
      await tx.query(await readFile(`${root}/${name}`, 'utf8'));
      await tx.query('INSERT INTO schema_migrations(name) VALUES($1)', [name]);
    }
  });
}
