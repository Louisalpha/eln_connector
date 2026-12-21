import {boundWorkspace} from './binding.mjs';
import {runWorkBuddyServer} from './src/workbuddy-mcp.mjs';

try {
  if (process.argv.length !== 2) throw Error();
  const workspace = boundWorkspace();
  await runWorkBuddyServer({workspace});
} catch {
  console.error('鹰谷记录暂时无法连接，请检查本机工作区与插件绑定。');
  process.exitCode = 1;
}
