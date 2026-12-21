import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {directory,fail,json,local,marketName,object,pluginId,read,requireSafe,samePath,stat,version} from './files.mjs';

function commandEnv(profile,config,platform) {
  const env={
    HOME:profile,USERPROFILE:profile,WORKBUDDY_CONFIG_DIR:config,CODEBUDDY_CONFIG_DIR:config,
    NO_COLOR:'1',CI:'1',DISABLE_TELEMETRY:'1',CODEBUDDY_SKIP_GIT_BASH_CHECK:'1',
  };
  for(const key of ['TMPDIR','TEMP','TMP','LANG','LC_ALL','SystemRoot','WINDIR','LOCALAPPDATA',
    'APPDATA','ProgramData','ProgramFiles','ProgramFiles(x86)','USER','USERNAME','LOGNAME']){
    if(process.env[key])env[key]=process.env[key];
  }
  env.PATH=platform==='win32'?[path.join(env.SystemRoot,'System32'),
    path.join(env.SystemRoot,'System32','WindowsPowerShell','v1.0')].join(';'):'/usr/bin:/bin:/usr/sbin:/sbin';
  return env;
}

// Only use WorkBuddy's own management commands in the current user scope.
// Do not display CLI diagnostics: they may contain names, paths or host logs.
export function workBuddy({cli,config,profile,platform=process.platform,run=spawnSync}) {
  const env=commandEnv(profile,config,platform);
  function command(args){
    const r=run(process.execPath,['--disable-warning=ExperimentalWarning',cli,'plugin',...args],{
      cwd:profile,env,windowsHide:true,timeout:45000,encoding:'utf8',shell:false,
      stdio:['ignore','pipe','pipe'],maxBuffer:4*1024*1024,
    });
    if(r.error||r.signal||r.status!==0||typeof r.stdout!=='string')fail(11);
    return r.stdout.trim();
  }
  return {
    installed(){
      let items;
      try{items=JSON.parse(command(['list','--json']));}catch{fail(11);}
      if(!Array.isArray(items)||!items.every(r=>object(r)&&typeof r.id==='string'))fail(11);
      const ours=items.filter(r=>r.id.split('@')[0].toLowerCase()==='ineln');
      if(!ours.length)return null;
      const [entry]=ours;
      requireSafe(ours.length===1&&entry.scope==='user'&&entry.id===pluginId&&
        typeof entry.enabled==='boolean'&&version(entry.version));
      const cache=path.join(config,'plugins','cache',marketName,'ineln',entry.version);
      requireSafe(samePath(local(entry.installPath),cache));
      return {version:entry.version,enabled:entry.enabled,cache};
    },
    add(market){command(['marketplace','add',market]);},
    install(update){command([update?'update':'install',pluginId,'--scope','user']);},
    disable(){command(['disable',pluginId,'--scope','user']);},
  };
}

export function registered(plugins,market) {
  const file=path.join(plugins,'known_marketplaces.json');
  if(!stat(file))return false;
  const all=json(read(file));
  requireSafe(object(all));
  const matches=Object.keys(all).filter(name=>name.toLowerCase()===marketName);
  if(!matches.length)return false;
  const item=all[marketName];
  requireSafe(matches.length===1&&item?.source?.source==='directory'&&
    samePath(local(item.source.path),market)&&samePath(local(item.installLocation),market)&&
    (!item.manifestName||item.manifestName===marketName)&&directory(market));
  return true;
}
