// This resource can outlive the MCP process. It holds no launch URL or
// credentials. Only a real click asks the host to open a fresh review.
import {appVersion} from './app-version.mjs';

// Both the sidebar and the app offer this exact user-visible request. The
// plugin cannot create a schedule or infer whether the host enabled one.
export const setupRequest='请在 WorkBuddy 准备本地定时任务“鹰谷收件”，默认每小时执行。已有同名同用途任务就沿用原频率，不重复创建。由我确认后启用，并检查一次。任务内容为“用「鹰谷记录」插件检查当前投递文件夹，用支持看图的模型整理到待审，仅汇报变化，禁止登录、上传或提交”。';

export const arrivalResource = {
  uri: 'ui://ineln/arrival.html', name: '收件结果', mimeType: 'text/html;profile=mcp-app',
  description: '收件时的份数和时间。打开待审时在当前对话重新读取最新记录。',
};
export const arrivalTool = {
  name: 'eln_digest',
  description: '本轮收件和整理结束后汇总一次。只返回匿名份数。notify 为 false 时静默结束。不能用于提交或设置定时任务。',
  inputSchema: {type: 'object', properties: {}, additionalProperties: false},
  annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false},
  _meta: {ui: {resourceUri: arrivalResource.uri}, 'ui/resourceUri': arrivalResource.uri},
};

// Keep the resource independent of the latest run. A cached resource gets
// its own snapshot through the standard tool-result notification.
export function arrivalCard() {
  return {...arrivalResource, _meta: {ui: {prefersBorder: true}}, text: `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>鹰谷收件</title>
<style>
:root{color-scheme:light dark;font:14px/1.55 system-ui,"Microsoft YaHei",sans-serif}
body{margin:0}main{padding:14px 16px}header{display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap}
strong{font-size:17px}small{font-size:12px;opacity:.76}p{margin:7px 0 0}
button{padding:8px 16px;border:0;border-radius:9px;background:#006d64;color:#fff;font:inherit;cursor:pointer}
button:disabled{opacity:.7;cursor:default}button:focus-visible{outline:3px solid #e7ad49;outline-offset:3px}
</style></head><body>
<main hidden><header><div><strong id="result"></strong><br><small id="time"></small></div>
<button hidden type="button">打开待审</button></header>
<p id="details"></p><p id="hint" role="status">回复“打开鹰谷待审”查看最新记录。</p></main>
<script>
const main=document.querySelector('main'),button=document.querySelector('button');
const label=document.querySelector('#result'),time=document.querySelector('#time');
const details=document.querySelector('#details'),hint=document.querySelector('#hint');
const post=(method,params,id)=>parent.postMessage({jsonrpc:'2.0',method,params,...(id?{id}:{})},'*');
const resize=()=>post('ui/notifications/size-changed',{height:Math.ceil(main.getBoundingClientRect().height)});
let ready=false,canSend=false,sent=false,hasResult=false,timer;
const fail=()=>{
  clearTimeout(timer);button.hidden=false;button.disabled=true;button.textContent='请在对话中打开';
  hint.textContent='若未打开，请回复“打开鹰谷待审”。';resize();
};
function update(){
  if(!ready||!hasResult||sent)return;
  button.hidden=!canSend;
  hint.hidden=canSend;
  main.hidden=false;resize();
}
function show(snapshot){
  if(hasResult||!snapshot||snapshot.notify!==true)return;
  const {at,added,prepared,pending,photos,uncertain,errors,recovered}=snapshot;
  if(![at,added,prepared,pending,photos,uncertain,errors].every(n=>Number.isSafeInteger(n)&&n>=0)
    ||at<1||at>8640000000000000||photos>pending||typeof recovered!=='boolean')return;
  label.textContent=pending?pending+' 份记录待审':uncertain?'有回执待核对':errors?'收件遇到问题':recovered?'收件已恢复':'待审已清空';
  time.textContent=new Date(at).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})+' 收件时';
  details.textContent=[added&&'新收 '+added+' 份',prepared&&'整理 '+prepared+' 份',
    photos&&'需看原图 '+photos+' 份',uncertain&&'回执待核对 '+uncertain+' 份',errors&&'异常 '+errors+' 项',
    recovered&&'已恢复'].filter(Boolean).join(' · ');
  details.hidden=!details.textContent;hasResult=true;update();
}
addEventListener('message',e=>{
  const m=e.data;
  if(e.source!==parent||m?.jsonrpc!=='2.0')return;
  if(m.id===1&&m.result&&!ready){
    ready=true;canSend=Boolean(m.result.hostCapabilities?.message?.text);
    post('ui/notifications/initialized',{});update();return;
  }
  if(m.method==='ui/notifications/tool-result'&&!m.params?.isError){
    let snapshot=m.params?.structuredContent;
    if(!snapshot&&m.params?.content?.[0]?.type==='text'){
      try{snapshot=JSON.parse(m.params.content[0].text);}catch{}
    }
    show(snapshot);return;
  }
  if(m.id===2&&sent){
    if(!m.result||m.result.isError||m.error){fail();return;}
    clearTimeout(timer);button.hidden=true;hint.hidden=false;
    hint.textContent='请在对话中查看最新待审。如文字留在输入框，请按发送。';resize();
  }
});
button.addEventListener('click',e=>{
  if(!e.isTrusted||!ready||!canSend||!hasResult||sent)return;
  sent=true;button.disabled=true;button.textContent='正在打开…';hint.hidden=false;
  hint.textContent='正在请求当前待审队列。';resize();timer=setTimeout(fail,5000);
  post('ui/message',{role:'user',content:[{type:'text',text:'打开鹰谷待审'}]},2);
});
post('ui/initialize',{appInfo:{name:'ineln',version:'${appVersion}'},appCapabilities:{},protocolVersion:'2026-01-26'},1);
</script></body></html>`};
}
