import {readFileSync} from 'node:fs';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {publicWorkBuddyFiles} from './prepare-workbuddy.mjs';
import {newDistributionPath,runtimeFiles,writeDistribution} from './distribution.mjs';

const text=data=>Buffer.from(new TextDecoder('utf-8',{fatal:true}).decode(data).replaceAll('\r\n','\n'));
const resource=name=>text(readFileSync(new URL('../integrations/workbuddy/distribution/'+name,import.meta.url)));
const macOnly=new Set(['scripts/launcher/keychain.js','scripts/src/macos-imaging.js']);

// All text, IDs, storage and review logic are shared. Only the launch command
// and native resources differ. No workspace or installed plugin is inspected.
export function pluginEntries({mac=false}={}) {
  const files=publicWorkBuddyFiles();
  if(files.has('scripts/binding.json'))throw Error('分发插件不能包含私人绑定。');
  const manifest=JSON.parse(files.get('mcp.json'));
  const server=manifest.mcpServers.ineln;
  server.command=mac?'./runtime/node':'./runtime/node.exe';
  server.cwd='./';
  files.set('mcp.json',Buffer.from(JSON.stringify(manifest,null,2)+'\n'));
  const entries=[{name:'安装说明.txt',data:resource('安装说明.txt')}];
  for(const [name,data] of files) {
    if(mac?name.endsWith('.ps1'):macOnly.has(name))continue;
    entries.push({name:'ineln/'+name,data:name.endsWith('.png')?data:text(data)});
  }
  if(mac)entries.push({name:'ineln/runtime/node',data:resource('mac-node.zsh'),mode:0o755});
  return entries;
}

export function packageWorkBuddy({runtimes,out}={}) {
  if(!runtimes?.trim()||!out?.trim())throw Error('用法 node scripts/package-workbuddy.mjs --runtimes DIR --out DIR');
  const winZip=newDistributionPath(path.join(out,'WorkBuddy-鹰谷记录-Windows-x64.zip'));
  const macZip=newDistributionPath(path.join(out,'WorkBuddy-鹰谷记录-macOS.zip'));
  const win=runtimeFiles(runtimes,'win-x64');
  const arm=runtimeFiles(runtimes,'darwin-arm64');
  const intel=runtimeFiles(runtimes,'darwin-x64');
  if(!win.license.equals(arm.license)||!arm.license.equals(intel.license))throw Error('运行时许可不一致。');
  const license={name:'ineln/runtime/LICENSE',data:win.license};
  const windows=[...pluginEntries(),license,{name:'ineln/runtime/node.exe',data:win.binary,mode:0o755}];
  const mac=[...pluginEntries({mac:true}),license,
    {name:'ineln/runtime/arm64/node',data:arm.binary,mode:0o755},
    {name:'ineln/runtime/x64/node',data:intel.binary,mode:0o755}];
  return [writeDistribution(winZip,windows),writeDistribution(macZip,mac)];
}

if(import.meta.main){
  try{
    const {values}=parseArgs({options:{runtimes:{type:'string'},out:{type:'string'}}});
    for(const result of packageWorkBuddy(values))
      console.log(result.sha256+'  '+path.basename(result.file)+'  '+result.count+' 个文件');
  }catch(error){
    console.error('插件打包失败。'+error.message);
    process.exitCode=1;
  }
}
