import {userInfo} from 'node:os';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {directory,fail,marketName,readBundle,requireSafe,verifyFiles} from './files.mjs';
import {registered,workBuddy} from './host.mjs';
import {locateWorkBuddy} from './locate.mjs';
import {examine,exclusive,inventory,paths,recover,transaction} from './market.mjs';

// Both native front ends use these same results. Never print raw exceptions,
// paths, credentials, environment variables or WorkBuddy's command output.
const messages={
  10:'没有找到 WorkBuddy。请先安装 WorkBuddy，或选择已安装的应用。',
  11:'无法读取 WorkBuddy 的插件状态。请更新并打开一次 WorkBuddy，再重试安装。',
  12:'安装包不完整或与本机不匹配。请重新下载对应系统的安装包。',
  13:'原插件、插件市场或记录库与预期不符，已停止安装。请保留原文件，检查是否有另一份同名插件或旧版绑定。',
  14:'安装未完成，已恢复本次改动的插件来源。请完全退出 WorkBuddy 后重试。',
  15:'暂时无法核实安装结果。请完全退出 WorkBuddy 后再运行一次安装程序。请勿手动删除插件目录或记录库。',
  17:'另一个安装程序正在运行。请等它完成。',
};
function ready(bundle,entry,action){
  const label='鹰谷记录 '+bundle.version;
  return entry.enabled?{exitCode:0,message:label+' '+action+'，已在 WorkBuddy 启用。'}:
    {exitCode:16,message:label+' 已安装，保持停用。要使用时，请在 WorkBuddy 的插件管理中启用「鹰谷记录」。'};
}

function respectDisabled(host,now,disabled,bundle,cache){
  if(!disabled||!now.enabled)return now;
  try{
    host.disable();
    const checked=host.installed();
    if(checked?.enabled===false&&checked.version===bundle.version&&checked.cache===cache)return checked;
  }catch{/* Leave the recovery marker in place. */}
  fail(15);
}

async function apply(p,bundle,host) {
  directory(path.dirname(p.manifest),true);
  const known=registered(p.plugins,p.market),market=inventory(p,bundle);
  // Even a missing entry can leave an older cached installation. Never let the
  // CLI overwrite an unrecognized directory under the target version.
  const cache=path.join(p.plugins,'cache',marketName,'ineln',bundle.version);
  try{if(directory(cache))verifyFiles(bundle,cache);}
  catch{throw Object.assign(Error('ineln-cache'),{exitCode:13,cache:true});}
  const installed=host.installed();
  const retry=recover(p,bundle,installed);
  const prior=await examine(p,bundle,installed,market.listed,retry);
  const current=installed?.version===bundle.version;
  const disabled=retry?.disabled||installed?.enabled===false;
  requireSafe(registered(p.plugins,p.market)===known);
  if(current&&prior&&known&&market.upToDate){
    requireSafe(inventory(p,bundle).upToDate);
    const now=respectDisabled(host,installed,disabled,bundle,cache);
    if(retry){
      const done=transaction(p,bundle,market,prior,installed,retry);
      done.confirm();
      done.finish();
    }
    return ready(bundle,now,'已就绪');
  }

  const change=transaction(p,bundle,market,prior,installed,retry);
  let attempting=false;
  try{
    change.publish();
    if(!known&&!registered(p.plugins,p.market))host.add(p.market);
    if(!registered(p.plugins,p.market))fail(14);
    requireSafe(inventory(p,bundle).upToDate);
    if(!current){
      attempting=true;
      // The CLI can exit 0 and still report an error. Even after a timeout,
      // inspect WorkBuddy's effective entry instead of replaying the install.
      try{host.install(!!installed);}catch{}
    }
    let now=host.installed();
    if(!now||now.version!==bundle.version){
      if((now?.version??null)===(installed?.version??null))attempting=false;
      fail(14);
    }
    attempting=true;
    requireSafe(now.cache===cache);
    now=respectDisabled(host,now,disabled,bundle,cache);
    verifyFiles(bundle,now.cache);
    verifyFiles(bundle,p.source);
    requireSafe(registered(p.plugins,p.market)&&inventory(p,bundle).upToDate);
    change.confirm();
    return ready(bundle,now,current?'已就绪':installed?'已更新':'已安装');
  }catch{
    // After the host may have switched versions keep both complete sources.
    // A retry can finish verification without an uninstall, reset or downgrade.
    if(attempting)fail(15);
    try{change.revert();change.confirm();}catch{fail(15);}
    fail(14);
  }finally{change.finish();}
}

export async function install({root=path.dirname(import.meta.dirname),platform=process.platform,
  profile=userInfo().homedir,config=process.env.WORKBUDDY_CONFIG_DIR||undefined,app,
  locate=locateWorkBuddy,connect=workBuddy}={}) {
  const bundle=readBundle(root,platform);
  const {cli}=locate({app,platform,profile});
  const p=paths({profile,config});
  const host=connect({platform,cli,profile:p.profile,config:p.config});
  return exclusive(p,()=>apply(p,bundle,host));
}

export function report(error){
  if(error?.cache===true)return {exitCode:13,message:'WorkBuddy 中已有同版本的插件文件，但内容不完整或有改动。请保留原记录库，核对插件来源后从插件管理中修复，勿删除个人文件。'};
  const exitCode=Object.hasOwn(messages,error?.exitCode)?Number(error.exitCode):15;
  return {exitCode,message:messages[exitCode]};
}

if(import.meta.main){
  let result;
  try{
    const {values:{app}}=parseArgs({options:{app:{type:'string'}}});
    result=await install({app});
  }catch(error){result=report(error);}
  process.stdout.write(result.message+'\n');
  process.exitCode=result.exitCode;
}
