// Only a refresh of a previously opened sidebar can exchange its one-use
// tab proof. Never replay its original URL, a form submit, or a remote call.
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const display=text=>{
  const main=document.createElement('main');
  main.id='restoreMessage';main.className='layout';
  const note=document.createElement('p');
  note.setAttribute('role','status');note.textContent=text;
  main.append(note);document.body.prepend(main);
  return main;
};
const loading=display('正在恢复本机审阅页…');
async function restore(){
  const proof=sessionStorage.getItem('ineln.resume');
  const nav=performance.getEntriesByType('navigation')[0];
  if(!/^[a-f0-9]{64}$/.test(proof)||(!document.wasDiscarded&&nav?.type!=='reload'&&nav?.type!=='back_forward'))throw Error();
  const before=Number(sessionStorage.getItem('ineln.scroll')||0);
  for(const ms of [0,150,350,750,1500,3000,5000,5000]){
    if(ms)await pause(ms);
    let response;
    try{
      response=await fetch('/api/library/resume',{method:'POST',headers:{'X-Resume-Proof':proof},
        credentials:'omit',redirect:'error',signal:AbortSignal.timeout(5000)});
    }catch{
      // Retry only this exchange with the same one-use proof. A consumed
      // proof will be rejected. Never retry a partially read success.
      continue;
    }
    if(response.status===409)continue;
    if(!response.ok)throw Error();
    const result=await response.json();
    for(const [name,value] of Object.entries({'workbuddy-entry':result.id,'workbuddy-window':result.owner,
      'workbuddy-resume':result.proof,'local-token':result.token})){
      const meta=document.createElement('meta');meta.name=name;meta.content=value;
      if(name==='workbuddy-entry'){
        meta.dataset.restore=String(result.history);
        if(result.life)meta.dataset.life=result.life;
        if(Number.isFinite(before))meta.dataset.scroll=String(Math.max(0,before));
      }
      document.head.append(meta);
    }
    await import('./app.js');
    loading.remove();document.body.classList.remove('restoring');
    return;
  }
  throw Error();
}
try{await restore();}
catch{
  loading.remove();
  display(document.head.querySelector('meta[name="ineln-standalone"]')?
    '本次连接已结束。请重新打开鹰谷记录，从记录库继续审阅。':'请在 WorkBuddy 说「打开鹰谷待审」，继续审阅已保存在本机的稿件。');
}
