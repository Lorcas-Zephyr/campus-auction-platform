import { writeFile } from 'node:fs/promises';
import { openapi } from '../src/openapi.js';
await writeFile(new URL('../../backend/openapi.json',import.meta.url),JSON.stringify(openapi,null,2)+'\n');
console.log('已生成 backend/openapi.json');
