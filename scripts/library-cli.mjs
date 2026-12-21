// Local diagnostics. Does not load or invoke any provider.
import { fileURLToPath } from 'node:url';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { openLibrary } from '../src/library-store.mjs';
import { scanInbox } from '../src/inbox.mjs';


const args=process.argv.slice(2);
const root=fileURLToPath(new URL('../../',import.meta.url));
let library;
try {
  if (args.length!==1 || !['scan','status'].includes(args[0])) throw Error();
  if (!['本机数据','本机数据/工作台'].every(name=>lstatSync(path.join(root,name)).isDirectory())) throw Error();
  library=openLibrary(root);
  const extra={};
  if (args[0]==='scan') {
    const {added,pending,skipped,failed}=await scanInbox(library);
    Object.assign(extra,{added,pending,skipped,failed});
  }
  process.stdout.write(JSON.stringify({...library.stats(),...extra})+'\n');
} catch {
  process.stderr.write('请在已配置的本机工作区使用 status 或 scan。记录库不可用时请在 WorkBuddy 查看鹰谷记录。\n');
  process.exitCode=1;
} finally { library?.close(); }
