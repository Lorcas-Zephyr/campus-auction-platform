import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import EmbeddedPostgres from 'embedded-postgres';

// TEST_DATABASE_URL 若提供，应指向专用测试库；测试只创建、删除随机命名的 schema。
let postgres: EmbeddedPostgres|undefined;
let directory: string|undefined;
let url=process.env.TEST_DATABASE_URL;
let exitCode=1;
try {
  if (!url) {
    if (typeof process.getuid==='function' && process.getuid()===0) throw new Error('请以普通用户运行 npm test，或提供 TEST_DATABASE_URL；测试不会创建系统用户');
    const server=createServer();
    await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
    const address=server.address();
    if (!address || typeof address==='string') throw new Error('无法分配测试端口');
    const port=address.port;
    await new Promise<void>((resolve,reject) => server.close(error => error ? reject(error) : resolve()));
    directory=await mkdtemp(join(tmpdir(),'campus-postgres-'));
    postgres=new EmbeddedPostgres({databaseDir:join(directory,'data'),user:'campus_test',password:'local_test_only',port,persistent:false,onLog:() => {},onError:message => { if (String(message).includes('FATAL')) console.error(message); },postgresFlags:['-h','127.0.0.1']});
    await postgres.initialise();
    await postgres.start();
    url=`postgres://campus_test:local_test_only@127.0.0.1:${port}/postgres`;
  }
  const child=spawn(process.execPath,['--import','tsx','--test','--test-concurrency=1','backend/tests/backend.test.ts'],{stdio:'inherit',env:{...process.env,TEST_DATABASE_URL:url}});
  exitCode=await new Promise<number>((resolve,reject) => { child.once('error',reject);child.once('exit',code => resolve(code ?? 1)); });
} catch (error) {
  console.error(error);
} finally {
  if (postgres) await postgres.stop();
  if (directory) await rm(directory,{recursive:true,force:true});
}
// embedded-postgres 的退出钩子会以 0 处理 beforeExit；显式保留测试进程的退出码。
process.exit(exitCode);
