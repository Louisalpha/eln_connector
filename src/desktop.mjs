// Desktop and WorkBuddy open the same review application. Only the host
// launch, profile and lifetime differ. No project files are used as settings.
import path from 'node:path';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {openWorkbench, startGuiServer} from './local-gui-server.mjs';
import {personalWorkspace} from './personal-workspace.mjs';
import {LibraryError} from './library-store.mjs';
import {appVersion} from './app-version.mjs';

export async function startDesktop({
  workspace=personalWorkspace(), launch=openWorkbench, graceMs=120000, services={},
}={}) {
  // A quiet, connected reader has no timeout. A reload, laptop suspend or a
  // temporary disconnect can resume the same window until the grace expires.
  let timer,app,closing;
  const lifetime=Promise.withResolvers();
  function close() {
    if (!closing) {
      clearTimeout(timer);
      closing=app.close();
      closing.then(lifetime.resolve,lifetime.reject);
    }
    return closing;
  }
  function presence(event) {
    clearTimeout(timer);
    if (closing || event==='connected') return;
    timer=setTimeout(()=>{
      if(app.inUse())presence('busy');
      else void close();
    },graceMs);
  }
  app=await startGuiServer({...services,workRoot:path.join(workspace,'本机数据'),
    libraryRoot:workspace,standalone:true,onPresence:presence});
  try {
    presence('waiting');
    if(!await launch(app.issueEntry({context:randomUUID()})))throw Error('无法打开默认浏览器。');
  } catch (error) {
    await close();
    throw error;
  }
  return {close,closed:lifetime.promise};
}

// The check never looks up a real library, calls a provider or opens a browser.
export async function checkDesktop() {
  const workspace=realpathSync.native(mkdtempSync(path.join(tmpdir(),'ineln-check-')));
  try {
    let entry;
    const app=await startDesktop({workspace,services:{store:{},aiKeyStore:null,localAppData:null},
      launch:url=>{entry=url;return true;}});
    try {
      const response=await fetch(entry,{headers:{'Sec-Fetch-Dest':'document'},mode:'same-origin'});
      // A general HTTP client cannot use a one-time browser navigation.
      if (response.status!==403)throw Error();
      const asset=await fetch(new URL('/app.js',entry));
      if(!asset.ok || !(await asset.text()).includes('createLibraryPanel'))throw Error();
      console.log('鹰谷记录 '+appVersion+' 本机记录库、页面服务和访问检查通过。');
    } finally {await app.close();}
    if(process.platform==='darwin'){
      const check=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning',
        fileURLToPath(new URL('./macos-imaging-check.mjs',import.meta.url))],
        {timeout:180000,stdio:'inherit',windowsHide:true});
      if(check.status!==0)throw Error();
    }
  } finally {
    rmSync(workspace,{recursive:true,force:true,maxRetries:3});
  }
}

if(import.meta.main){
  try {
    if(process.argv.length===3 && process.argv[2]==='--self-check')await checkDesktop();
    else if(process.argv.length===2){
      const app=await startDesktop();
      for(const name of ['SIGTERM','SIGINT'])process.once(name,()=>void app.close());
      await app.closed;
    } else process.exitCode=2;
  } catch (error) {
    const library=error instanceof LibraryError||error?.code?.startsWith('ERR_SQLITE');
    console.error(library?'无法打开本机记录库。请检查原工作区、磁盘和访问权限，保留原有绑定。':
      '鹰谷记录未能启动或自检未通过。请检查程序完整性和当前账户的访问权限。');
    process.exitCode=library?3:1;
  }
}
