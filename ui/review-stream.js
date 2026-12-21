// The server opens with a blank line and repeats it every 15 seconds.
// Allow a missed beat and some scheduling jitter in a suspended web view.
const handshake=5000, silence=35000, backoff=[500,1000,2000,4000,8000,15000];

export function createReviewStream({headers,onReady,onChange,onStatus,hidden=false}) {
  let running=false,announced=false,current,next,warning,failures=0,status;
  let epoch=0;
  const panelHeaders=()=>epoch||hidden?{...headers,'X-Review-Visibility':epoch+(hidden?':hidden':':visible')}:headers;
  function visibility(value){
    if(hidden===value)return;
    hidden=value;
    const sent=++epoch;
    if(!running)return;
    // The browser may suspend a hidden tab. Leave its stream connected
    // while revoking conversational edits on that page. A retry can
    // convey the latest visibility on the stream handshake itself.
    void fetch('/api/library/events',{method:'POST',headers:panelHeaders(),keepalive:true,
      credentials:'omit',redirect:'error',signal:AbortSignal.timeout(5000)})
      .then(response=>{if(!response.ok)throw Error();})
      .catch(()=>{if(running&&sent===epoch)void connect(true);});
  }
  function ready(){
    if(!announced){announced=true;onReady();}
  }
  function report(code){
    if(status!==code){status=code;onStatus(code);}
  }
  function change(stream){
    // A slow list read must not hold up heartbeats. The library panel owns
    // coalescing, edit conflicts and any errors from its read.
    void Promise.resolve().then(()=>current===stream&&onChange()).catch(()=>{});
  }
  function release(){
    clearTimeout(next);
    const old=current;
    current=undefined;
    if(!old)return;
    clearTimeout(old.timer);
    clearTimeout(old.stable);
    old.controller.abort();
    void old.reader?.cancel().catch(()=>{});
  }
  function stop(){
    running=false;
    release();
    clearTimeout(warning);
    warning=undefined;
    failures=0;
  }
  function failed(stream,expired=false){
    if(current!==stream)return;
    release();
    ready();
    if(expired){
      stop();
      report('expired');
      return;
    }
    if(!running||current)return;
    next=setTimeout(()=>connect(true),backoff[Math.min(failures++,backoff.length-1)]);
    if(failures>=4)report('offline');
    else if(!warning)warning=setTimeout(()=>{
      warning=undefined;
      if(running&&!current?.open&&failures<4)report('retrying');
    },1200);
  }
  function guard(stream,ms){
    clearTimeout(stream.timer);
    stream.deadline=Date.now()+ms;
    stream.timer=setTimeout(()=>failed(stream),ms);
  }
  async function connect(recover){
    release();
    const stream=current={controller:new AbortController(),recover};
    guard(stream,handshake);
    try {
      const response=await fetch('/api/library/events',{
        headers:panelHeaders(),credentials:'omit',redirect:'error',signal:stream.controller.signal,
      });
      if(current!==stream){void response.body?.cancel().catch(()=>{});return;}
      if([401,403,412].includes(response.status))return failed(stream,true);
      if(!response.ok||!response.body)return failed(stream);
      const decoder=new TextDecoder();
      stream.reader=response.body.getReader();
      let pending='';
      for(;;){
        const {value,done}=await stream.reader.read();
        if(current!==stream)return;
        if(done)break;
        pending+=decoder.decode(value,{stream:true});
        if(pending.length>65536)break;
        const lines=pending.split('\n');
        pending=lines.pop();
        if(!lines.length)continue;
        let changed=false;
        for(const line of lines)if(line.trim()){JSON.parse(line);changed=true;}
        guard(stream,silence);
        if(!stream.open){
          stream.open=true;
          clearTimeout(warning);
          warning=undefined;
          // Some hosts repeatedly open and immediately close a stream.
          // Only a sustained connection should reset the backoff.
          stream.stable=setTimeout(()=>{
            if(current===stream){failures=0;report('online');}
          },1000);
          if(!failures)report('online');
          ready();
          if(stream.recover)changed=true;
        }
        if(changed)change(stream);
      }
    }catch{/* Transport or framing failure. Reopen only this local stream. */}
    failed(stream);
  }
  function start(recover=false){
    if(running||status==='expired')return;
    running=true;
    void connect(recover);
  }
  function wake(){
    if(!running)return;
    if(!current||Date.now()>=current.deadline)void connect(true);
    else if(current.open)change(current);
    else current.recover=true;
  }
  function retry(){
    if(!running)return;
    if(current?.open)wake();
    else void connect(true);
  }
  return {start,stop,retry,wake,visibility};
}
