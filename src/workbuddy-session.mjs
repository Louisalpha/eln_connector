// A review belongs to the visible panel, not the lifetime of a stdio call.
// Only an explicit eln_review starts a process. Intake never starts one.
import {spawn} from 'node:child_process';
import {channel as diagnostics} from 'node:diagnostics_channel';
import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {once} from 'node:events';
import {constants} from 'node:fs';
import {chmod,lstat,mkdir,open,realpath,rmdir,unlink,writeFile} from 'node:fs/promises';
import {createConnection,createServer} from 'node:net';
import {tmpdir,userInfo} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {LibraryError} from './library-store.mjs';

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
// This optional binding stays on the private pipe. A restored record may
// have the same ID and version as an earlier, now invalid, review.
const validLife=({id,life})=>life===undefined||typeof id==='string'&&uuid.test(id)&&
  typeof life==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(life);
// macOS aliases /var and /tmp to /private/*. Only resolve this OS temporary
// location. The workspace itself still goes through the library's checks.
async function temporaryDirectory(dir=tmpdir()){
  if(process.platform==='win32')return dir;
  if(!path.isAbsolute(dir)||dir.startsWith('//'))throw Error();
  const canonical=await realpath(dir);
  const meta=await lstat(canonical);
  if(!meta.isDirectory() || (meta.uid!==process.getuid()&&meta.uid!==0) ||
     (meta.mode&0o022)&&!(meta.mode&0o1000))throw Error();
  return canonical;
}
async function locator(workspace,context){
  if(typeof context!=='string'||!uuid.test(context))throw Error();
  const hash=createHash('sha256').update(JSON.stringify([path.resolve(workspace),context])).digest('hex');
  return path.join(await temporaryDirectory(),'ineln-view-'+hash+'.key');
}
// Darwin's sockaddr_un allows 103 bytes plus the terminator. Measure the
// encoded path, not UTF-16 units. Keep even a fallback inside a fresh 0700
// directory. Only the socket moves, never the key or a user's material.
export function reviewIpcPath(key,temp,platform=process.platform){
  const tag=createHash('sha256').update(key).digest('hex').slice(0,40);
  if(platform==='win32')return '\\\\.\\pipe\\ineln-'+tag;
  const endpoint=root=>path.posix.join(root,'ineln-'+tag,'s');
  const local=endpoint(temp);
  return Buffer.byteLength(local)<=103?local:endpoint(platform==='darwin'?'/private/tmp':'/tmp');
}
async function listen(server,peers,key,file){
  const endpoint=reviewIpcPath(key,path.dirname(file));
  const dir=process.platform==='win32'?null:path.dirname(endpoint);
  if(dir){
    if(await temporaryDirectory(path.dirname(dir))!==path.dirname(dir))throw Error();
    await mkdir(dir,{mode:0o700}); // Exclusive. Never reuse another listener's directory.
  }
  async function stop(){
    const closing=server.listening?new Promise(resolve=>server.close(resolve)):null;
    for(const socket of peers)socket.destroy();
    await closing;
    // Node unlinks its socket on close. Only remove our now-empty directory.
    if(dir)await rmdir(dir).catch(()=>{});
  }
  try{
    if(dir){
      const meta=await lstat(dir);
      if(!meta.isDirectory()||meta.uid!==process.getuid()||meta.mode&0o077)throw Error();
    }
    server.listen(endpoint);
    await once(server,'listening');
    if(dir)await chmod(endpoint,0o600);
    return stop;
  }catch(error){await stop();throw error;}
}
const sign=(key,data)=>createHmac('sha256',key).update(data).digest('hex');
const verifies=(key,data,proof)=>typeof proof==='string'&&/^[a-f0-9]{64}$/.test(proof)&&
  timingSafeEqual(Buffer.from(sign(key,data)),Buffer.from(proof));

// Never transmit a document, an edit, or a browser credential over the
// rendezvous. The caller gets just a signed snapshot of the live cursor.
// Closing the socket releases an edit guard, even if the caller crashed.
function line(socket,limit=1024){
  return new Promise((resolve,reject)=>{
    if(socket.destroyed||socket.readableEnded)return reject(Error());
    let value='';
    function finish(error){
      socket.off('data',data).off('close',closed);
      if(error)reject(error);else resolve(value.slice(0,-1));
    }
    const closed=()=>finish(Error());
    function data(part){
      value+=part;
      if(value.length>limit)return finish(Error());
      if(value.includes('\n'))finish(value.indexOf('\n')===value.length-1?null:Error());
    }
    socket.on('data',data).once('close',closed);
  });
}
async function serveCursor(workspace,context,app){
  const file=await locator(workspace,context), key=randomBytes(32);
  const peers=new Set();
  const server=createServer(async socket=>{
    peers.add(socket);
    let lease;
    socket.on('error',()=>socket.destroy()).once('close',()=>{peers.delete(socket);lease?.release?.();});
    socket.setTimeout(3000,()=>socket.destroy());
    try{
      const [challenge,proof]=String(await line(socket)).split(' ');
      if(!/^[01][a-f0-9]{64}$/.test(challenge)||!verifies(key,challenge,proof))throw Error();
      lease=app.inspectPanel(challenge.startsWith('1'));
      const text=JSON.stringify(lease.scope);
      socket.setTimeout(12000);
      socket.write(sign(key,challenge+text)+' '+text+'\n');
      if(lease.release)lease.release(await line(socket)==='changed');
      socket.end();
    }catch{socket.destroy();}
  });
  server.maxConnections=8;
  const stop=await listen(server,peers,key,file);
  server.on('error',()=>server.close());
  try{await writeFile(file,key,{flag:'wx',mode:0o600});}
  catch(error){await stop();throw error;}
  return async()=>{
    await stop();
    await unlink(file).catch(()=>{});
    key.fill(0);
  };
}
export async function inspectReviewSession(workspace,context,edit){
  let socket;
  try{
    const file=await locator(workspace,context);
    const key=await readKey(file);
    const challenge=(edit?'1':'0')+randomBytes(32).toString('hex');
    socket=createConnection(reviewIpcPath(key,path.dirname(file)));
    socket.on('error',()=>socket.destroy());
    socket.setTimeout(3000,()=>socket.destroy());
    socket.write(challenge+' '+sign(key,challenge)+'\n');
    const reply=await line(socket),text=reply.slice(65);
    if(reply[64]!==' '||!verifies(key,challenge+text,reply.slice(0,64)))throw Error();
    const {live,turn}=JSON.parse(text);
    if(!Number.isSafeInteger(turn)||turn<0||live&&(live.context!==context||live.turn!==turn||!validLife(live)))throw Error();
    if(!edit)socket.end();
    return {live,turn,release(changed){if(edit)socket.end(changed?'changed\n':'done\n');}};
  }catch{
    socket?.destroy();
    throw new LibraryError('暂时无法核对原审阅页。请保留该页并重新读取当前稿，不要沿用旧编号改稿。',409);
  }
}

// Use elapsed time and a generous reconnect window. No viewer timer runs
// during a live stream. Never abandon a save or receipt check in flight.
export function panelLifetime({inUse,close,unopened=120000,grace=180000}){
  let timer,closed=false;
  function schedule(ms,allowWake){
    const deadline=Date.now()+ms;
    timer=setTimeout(()=>{
      // A delayed cleanup timer may be the first callback after the computer
      // wakes. Give the original tab time to resume and reconnect first.
      if(allowWake&&Date.now()-deadline>5000)return schedule(30000,true);
      if(inUse())return schedule(5000,allowWake);
      closed=true;
      void close();
    },ms);
  }
  return state=>{
    if(closed)return;
    clearTimeout(timer);
    if(state==='closing'){closed=true;return;}
    if(state!=='connected')schedule(state==='waiting'?unopened:grace,state!=='waiting');
  };
}

// WorkBuddy may run with an arbitrary cwd and extra runtime flags. The
// detached worker runs our current Node binary, without a shell, preloads,
// credentials from the model host, or a dependency on a login shell PATH.
export function unixReviewEnvironment(temp,source=process.env){
  const env={PATH:'/usr/bin:/bin:/usr/sbin:/sbin',TMPDIR:temp,TMP:temp,TEMP:temp};
  for(const name of ['HOME','USER','LOGNAME','LANG','LC_ALL','LC_CTYPE','TZ','__CF_USER_TEXT_ENCODING']){
    if(source[name])env[name]=source[name];
  }
  return env;
}
async function openApplication(invite,failed){
  const page=fileURLToPath(import.meta.url);
  if(process.platform!=='win32'){
    const app=spawn(process.execPath,['--disable-warning=ExperimentalWarning',page,invite],{
      cwd:path.dirname(page),env:unixReviewEnvironment(path.dirname(invite)),
      detached:true,stdio:'ignore',shell:false,
    });
    app.once('exit',failed);
    await once(app,'spawn');
    app.unref();
    return ()=>app.off('exit',failed);
  }
  // Use the signed-in Windows desktop to keep this finite, user-initiated
  // view alive after the caller's stdio job ends.
  const powershell=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  const start=[
    "$ErrorActionPreference='Stop'",
    "$shell=New-Object -ComObject Shell.Application",
    "[object]$desktop=0;[object]$root=$null;[int]$handle=0",
    "$view=$shell.Windows().FindWindowSW([ref]$desktop,[ref]$root,8,[ref]$handle,1)",
    "if(!$view.Document.Application){throw 'Windows desktop unavailable'}",
    "$quote=[char]34",
    "$arguments='--disable-warning=ExperimentalWarning '+$quote+$env:INELN_PAGE+$quote+' '+$quote+$env:INELN_INVITE+$quote",
    "$view.Document.Application.ShellExecute($env:INELN_NODE,$arguments,[IO.Path]::GetDirectoryName($env:INELN_PAGE),'open',0)",
  ].join('\n');
  const launcher=spawn(powershell,['-NoLogo','-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',start],{
    env:{...process.env,INELN_NODE:process.execPath,INELN_PAGE:page,INELN_INVITE:invite},
    stdio:'ignore',windowsHide:true,timeout:15000,
  });
  const [code]=await once(launcher,'close');
  if(code!==0)throw Error();
}
async function readKey(file){
  const before=await lstat(file,{bigint:true});
  const valid=meta=>meta.isFile()&&meta.size===32n&&meta.nlink===1n&&meta.ino===before.ino&&
    meta.dev===before.dev&&meta.ctimeNs===before.ctimeNs&&
    (process.platform==='win32'||(meta.uid===BigInt(process.getuid())&&!(meta.mode&0o077n)));
  if(!valid(before))throw Error();
  const handle=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try{
    if(!valid(await handle.stat({bigint:true})))throw Error();
    const key=Buffer.alloc(32);
    if((await handle.read(key,0,32,0)).bytesRead!==32||!valid(await lstat(file,{bigint:true})))throw Error();
    return key;
  }finally{await handle.close();}
}
const started=diagnostics('ineln.review.started');
function send(socket,key,object){
  const text=JSON.stringify(object);
  socket.write(sign(key,text)+' '+text+'\n');
}
async function receive(socket,key){
  const packet=await line(socket,65536),text=packet.slice(65);
  if(packet[64]!==' '||!verifies(key,text,packet.slice(0,64)))throw Error();
  return JSON.parse(text);
}
export async function startReviewSession(workspace,entry,panelTiming){
  // Private, short-lived bootstrap. Only a random key enters the temporary
  // file. The workspace and one-use URL travel on the signed local pipe.
  const key=randomBytes(32),ready=Promise.withResolvers(),peers=new Set();
  const owner=userInfo().homedir;
  const bridge=createServer(async socket=>{
    peers.add(socket);
    socket.setEncoding('utf8');
    socket.on('error',()=>socket.destroy()).once('close',()=>peers.delete(socket));
    socket.setTimeout(16000,()=>socket.destroy());
    try{
      const {pid,home}=await receive(socket,key);
      if(!Number.isSafeInteger(pid)||pid<=0||home!==owner)throw Error();
      send(socket,key,{workspace,entry,panelTiming,localAppData:process.platform==='win32'?process.env.LOCALAPPDATA:undefined});
      const {url}=await receive(socket,key);
      if(!/^http:\/\/127\.0\.0\.1:\d+\/\?open=[a-f0-9]{64}$/.test(url))throw Error();
      ready.resolve({socket,pid,url});
    }catch{socket.destroy();}
  });
  bridge.maxConnections=4;
  let deadline,stop,file,created=false;
  try{
    file=path.join(await temporaryDirectory(),'ineln-open-'+randomBytes(24).toString('hex')+'.key');
    await writeFile(file,key,{flag:'wx',mode:0o600});
    created=true;
    stop=await listen(bridge,peers,key,file);
    bridge.on('error',ready.reject);
    deadline=setTimeout(()=>ready.reject(Error()),20000);
    const [detach,reply]=await Promise.all([openApplication(file,()=>ready.reject(Error())),ready.promise]);
    detach?.();
    if(reply.socket.destroyed)throw Error();
    await new Promise((resolve,reject)=>reply.socket.end('ok\n',error=>error?reject(error):resolve()));
    peers.delete(reply.socket);
    started.publish({pid:reply.pid});
    return {origin:new URL(reply.url).origin,context:entry.context,issueEntry:()=>reply.url};
  }catch{
    throw new LibraryError('审阅页未能启动。请在本机 WorkBuddy 中重新打开待审。');
  }finally{
    clearTimeout(deadline);
    await stop?.();
    key.fill(0);
    if(created)await unlink(file).catch(()=>{});
  }
}
async function host(file){
  if(!path.isAbsolute(file)||!/^ineln-open-[a-f0-9]{48}\.key$/.test(path.basename(file)))throw Error();
  if(process.platform==='win32'&&!/^[a-z]:\\/i.test(file))throw Error();
  if(process.platform!=='win32'&&path.dirname(file)!==await temporaryDirectory())throw Error();
  const key=await readKey(file);
  const socket=createConnection(reviewIpcPath(key,path.dirname(file)));
  socket.setEncoding('utf8');
  socket.on('error',()=>socket.destroy());
  socket.setTimeout(20000,()=>socket.destroy());
  let app,stopCursor,closing,presence;
  function close(){
    presence?.('closing');
    return closing??=Promise.allSettled([stopCursor?.(),app?.close()]).then(results=>{
      if(results.some(item=>item.status==='rejected'))process.exitCode=1;
    });
  }
  try{
    await once(socket,'connect');
    send(socket,key,{pid:process.pid,home:userInfo().homedir});
    const {workspace,entry,panelTiming,localAppData}=await receive(socket,key);
    if(!validLife(entry))throw Error();
    // Use the same profile directories as the issuing connector, including
    // isolated test homes. No inheritance of shell commands or Node flags.
    const temp=path.dirname(file);
    Object.assign(process.env,{TMP:temp,TEMP:temp,TMPDIR:temp});
    if(localAppData)process.env.LOCALAPPDATA=localAppData;
    presence=panelLifetime({...panelTiming,inUse:()=>app.inUse(),close});
    const {startGuiServer,launchOptions}=await import('./local-gui-server.mjs');
    app=await startGuiServer({...await launchOptions(['--library'],workspace),workbuddy:true,onPresence:presence});
    stopCursor=await serveCursor(workspace,entry.context,app);
    if(process.platform!=='win32'){
      process.once('SIGTERM',close);
      process.once('SIGINT',close);
    }
    const url=app.issueEntry(entry);
    if(socket.destroyed)throw Error();
    send(socket,key,{url});
    if(await line(socket)!=='ok')throw Error();
    presence('waiting');
  }catch{
    await close();
    process.exitCode=1;
  }finally{key.fill(0);socket.destroy();}
}
if(import.meta.main&&process.argv.length===3){
  try{await host(process.argv[2]);}catch{process.exitCode=1;}
}
