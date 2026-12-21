// A read-only comparison can authorize one specific existing-page update.
// Neither the browser nor the page number supplies the canonical page ID.
import {createHash, randomUUID} from 'node:crypto';

const targetId=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,96}$/.test(value)&&!/^0+$/.test(value);
function submission(current,body){
  const {id,v,head}=current.local;
  return createHash('sha256').update(JSON.stringify([
    current.sourceId,id,v,head,current.revision,body.revision,
    body.target.type,body.target.value,body.title,body.keywords,body.rows,
    body.attachDocx===true,body.attachSource===true,body.attachmentIds,body.attachmentRev,
    body.allowDuplicateAttachmentNames===true,body.compactSections===true,
    body.keepTargetMetadata===true,body.reuseExistingImages===true,
  ])).digest('hex');
}
export function createUpdateReview({deny,account,now=Date.now}){
  let ready;
  // Only a full-record receipt produced by this exact login can suggest an
  // original page. This is a lookup aid, never an update ticket. No identity
  // or new schema is written into libraries shared with earlier versions.
  const originals=new WeakMap();
  function rememberOriginal(shared,local,expId,delivery){
    if(!shared?.authSession||!local||!targetId(expId)||!['verified','unchanged'].includes(delivery))return;
    let pages=originals.get(shared);
    if(!pages)originals.set(shared,pages=new Map());
    pages.set(local.id,{life:local.life,version:local.v,expId,delivery});
  }
  function original(shared,entry){
    const pin=entry&&originals.get(shared)?.get(entry.id);
    if(pin&&pin.life===entry.life&&pin.version===entry.sentVersion&&pin.expId===entry.expId&&
       pin.delivery===entry.delivery&&entry.stage==='preview'&&!entry.protected&&!entry.held&&!entry.shelved&&
       !entry.previous&&!entry.replaced&&entry.head>pin.version)return pin.expId;
  }
  function clear(){ready=undefined;}
  function check(ok,reason='保存内容或账号已变化，请重新查看改动。'){
    if(!ok)deny(reason,409);
  }
  function comparison(current,job){
    clear();
    const {body,shared,options}=job;
    const digest=submission(current,body);
    let observed;
    function inspect({expId,fingerprint,title}){
      check(!observed&&targetId(expId)&&typeof fingerprint==='string'&&/^[a-f0-9]{64}$/.test(fingerprint)&&
        (!job.resolvedId||job.resolvedId===expId)&&
        (!options.expId||String(options.expId)===expId),'目标草稿不明确，请重新核对。');
      observed={expId,fingerprint,title:typeof title==='string'?title:''};
    }
    function issue(result){
      check(observed&&result.expId===observed.expId&&digest===submission(current,body),
        '无法核对原页，请重新查看改动。');
      const token=randomUUID();
      ready={token,shared,digest,expId:observed.expId,fingerprint:observed.fingerprint,expires:now()+600000};
      return {token,expId:observed.expId,title:observed.title,account:account(shared)};
    }
    return {inspect,issue};
  }
  function consume(current,job,activeSession){
    const pin=ready;
    clear();
    const {body,shared}=job;
    check(pin&&pin.token===body.updateToken&&pin.expires>now()&&pin.shared===shared&&
      shared===activeSession&&body.useTestedSession===true&&pin.digest===submission(current,body));
    return {
      expId:pin.expId,
      inspect({expId,fingerprint}){
        check(expId===pin.expId&&fingerprint===pin.fingerprint,'鹰谷原页已变化，请重新查看改动。');
      }
    };
  }
  return {clear,comparison,consume,rememberOriginal,original};
}
