// Remember only a verified destination for NEW drafts. The hint cannot
// authorise a write. Every reuse must match the current account's live list.
import {createHash,randomUUID} from 'node:crypto';
import {lstat,mkdir,open,readdir,rename,rmdir,unlink,writeFile} from 'node:fs/promises';
import {setTimeout as wait} from 'node:timers/promises';
import path from 'node:path';

const field=value=>typeof value==='string'&&value.trim()&&value.length<=500&&!/[\0-\x1f]/.test(value);
const generationId=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
export function newBook(value) {
  const id=String(value?.bookId??''),name=value?.name;
  return field(id)&&field(name)?{id,name}:undefined;
}
export function sameBook(a,b){
  return Boolean(a&&b&&field(a.id)&&field(a.name)&&a.id===b.id&&a.name===b.name);
}
// A verified save can finish in another review process. Serialize changes
// to the preference and its revocation, not the network calls. Publish a
// populated directory atomically so that its owner is always identifiable.
async function switchDestination(dir,change) {
  const lock=path.join(dir,'.target-switch');
  const token=process.pid+'-'+randomUUID();
  let owned=path.join(dir,'.target-'+token);
  await mkdir(owned,{mode:0o700});
  try {
    await writeFile(path.join(owned,token),'',{flag:'wx',mode:0o600});
    for(let tries=0;tries<60;tries++) {
      try {await rename(owned,lock);owned=lock;break;}
      catch(error) {
        if(!['EEXIST','ENOTEMPTY','EPERM','EACCES'].includes(error.code))throw error;
      }
      try {
        if(!(await lstat(lock)).isDirectory())return;
        const names=await readdir(lock);
        const match=names.length===1 && /^([1-9]\d{0,9})-(.+)$/.exec(names[0]);
        if(names.length && (!match || !generationId(match[2])))return;
        if(match) {
          try {process.kill(Number(match[1]),0);}
          catch(error) {
            if(error.code==='ESRCH') {
              const marker=path.join(lock,names[0]),meta=await lstat(marker);
              if(!meta.isFile() || meta.size || meta.nlink!==1)return;
              await unlink(marker);
            }
          }
        }
        if(!names.length)await rmdir(lock);
      } catch {/* Another process may already have released its marker. */}
      await wait(20);
    }
    if(owned===lock)await change();
  } finally {
    await unlink(path.join(owned,token)).catch(()=>{});
    await rmdir(owned).catch(()=>{});
  }
}

export function destinationMemory(dir,site,invalidateAttachmentChoices) {
  const file=path.join(dir,'上次新建位置.json');
  const accountKey=account=>field(account)?createHash('sha256').update(JSON.stringify([site,account])).digest('hex'):null;
  const owners=new WeakMap();
  let recent;
  async function read() {
    let handle;
    try{
      const meta=await lstat(file);
      if(!meta.isFile()||meta.nlink!==1||meta.size>8192)return;
      handle=await open(file,'r');
      const actual=await handle.stat();
      if(actual.ino!==meta.ino||actual.dev!==meta.dev||actual.size!==meta.size)return;
      const record=JSON.parse(await handle.readFile('utf8'));
      if(typeof record.key==='string'&&/^[a-f0-9]{64}$/.test(record.key)&&field(record.id)&&field(record.name)&&
         (record.generation===undefined||generationId(record.generation)))return record;
    }catch{/* A missing or damaged preference is simply no preference. */}
    finally{await handle?.close();}
  }
  return {
    attach(shared,account){
      const key=accountKey(account);
      if(recent?.shared===shared && owners.get(shared)!==key)recent=undefined;
      if(key)owners.set(shared,key);else owners.delete(shared);
    },
    hasAccount(shared){return owners.has(shared);},
    matchesAccount(shared,account){return !owners.has(shared)||owners.get(shared)===accountKey(account);},
    async attachmentScope(choice,{account,shared}) {
      const key=shared?owners.get(shared):accountKey(account);
      if(!key)return;
      const record=await read();
      if(record?.key!==key || !sameBook(record,choice))return;
      // Old files without a generation keep their original scope until the
      // first change. Returning to the same book never restores an old grant.
      const parts=['new',key,choice.id,choice.name];
      if(record.generation)parts.push(record.generation);
      return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
    },
    async recall(account) {return this.recallKey(accountKey(account));},
    async recallKey(key) {
      if(!key)return;
      const record=await read();
      if(record?.key===key)return {id:record.id,name:record.name};
    },
    async save(shared,value){
      const key=owners.get(shared),choice=newBook(value);
      if(!choice)return;
      const session=recent={shared,choice};
      if(!key)return;
      try{
        await switchDestination(dir,async()=>{
          const previous=await read();
          if(previous?.key===key && sameBook(previous,choice))return;
          if(owners.get(shared)!==key || recent!==session)return;
          const generation=randomUUID();
          const temp=path.join(dir,'.target-'+generation+'.tmp');
          const handle=await open(temp,'wx',0o600);
          try{
            try{await handle.writeFile(JSON.stringify({key,...choice,generation}));await handle.sync();}
            finally{await handle.close();}
            if(owners.get(shared)!==key || recent!==session)return await unlink(temp);
            await rename(temp,file);
          }catch(error){await unlink(temp).catch(()=>{});throw error;}
          if(previous)await invalidateAttachmentChoices?.();
        });
      }catch{/* Losing a convenience hint cannot invalidate a verified receipt. */}
    },
    async allowed(shared,choice){
      if(!owners.has(shared))return Boolean(recent&&recent.shared===shared&&sameBook(recent.choice,choice));
      return sameBook(await this.recallKey(owners.get(shared)),choice);
    },
    forSession(shared){return shared&&recent?.shared===shared?recent.choice:undefined;},
    clear(){recent=undefined;},
  };
}
