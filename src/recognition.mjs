import {randomUUID} from 'node:crypto';
import {AiError} from './ai-transport.mjs';
import {checkNotes, inspectReview} from './image-review.mjs';
import {cleanPages} from './image-pages.mjs';

export function selectedService(config) {
  return config?.enabled===true && (config.campusOnly===true || config.provider==='external');
}
const temporaryFailure=new Set(['NETWORK','AUTH','TIMEOUT','RATE_LIMIT','QUOTA','INVALID_MODEL','UPSTREAM','EMPTY_BODY','INCOMPLETE_STREAM']);
const canRetry=error=>error?.name!=='AbortError' && !error?.status && temporaryFailure.has(error?.code);
export function checkPictureChoice(body,allowLocal) {
  if(body.mode==='vision') {
    if(body.shareImages!==true || !selectedService(body.ai))throw new AiError('请确认图片发送范围及服务地址。');
    if(body.fallback && (body.ai.campusOnly!==true || body.fallback.provider!=='external' ||
      !selectedService(body.fallback) || body.shareFallback!==true))throw new AiError('请检查备用服务和图片发送范围。');
    if(body.fallback && typeof body.ai.apiKey==='string' && body.ai.apiKey.trim()===String(body.fallback.apiKey).trim())
      throw new AiError('备用服务需使用独立的外部 Key。','EXTERNAL_CONFIG');
  } else if (!allowLocal || !['offline','manual'].includes(body.mode) || body.shareImages===true) {
    throw new AiError('请选择识图方式。');
  }
}
export async function readPictureDraft(body,{assistantFor,signal,localReader,allowLocal=false}) {
  checkPictureChoice(body,allowLocal);
  const pages=cleanPages(body.pages),notes=checkNotes(body.notes),resultsOnly=body.resultsOnly===true;
  let result,method,notice='';
  const aborted=()=>{if(signal?.aborted) throw new AiError('已停止识别。','ABORTED');};
  const input={pages,notes,...(resultsOnly?{resultsOnly:true}:{})};
  async function readWith(config) {
    const assistant=await assistantFor(config);
    aborted();
    const answer=await assistant.reviewImage(input,{signal});
    aborted();
    const review=inspectReview({answer});
    if(!review.text.trim() && (body.fallback || body.localFallback)) throw new AiError('未识别出文字。','EMPTY_BODY');
    method=config.provider==='external'?'external':'campus';
    return review;
  }
  if (body.mode==='vision') {
    try { result=await readWith(body.ai); }
    catch (first) {
      aborted();
      if (!canRetry(first) && first.code!=='INVALID_STRUCTURE')throw first;
      let error=first;
      if (body.fallback) {
        try { result=await readWith(body.fallback); notice='校内识图未完成，已使用选定的备用服务。'; }
        catch(second) {
          aborted();
          if(!canRetry(second) && second.code!=='INVALID_STRUCTURE')throw second;
          error=second;
        }
      }
      if (!result && !(body.localFallback===true && allowLocal)) throw error;
    }
  }
  if(!result) {
    aborted();
    if(body.mode==='manual') {
      method='manual'; notice='请对照原图录入文字。';
      result=inspectReview({text:''});
    } else {
      try {
        const read=localReader??(await import('./windows-ocr.mjs')).readWindowsPages;
        const answer=await read(pages,{signal});
        aborted();
        result=inspectReview({text:answer.text});
        method='windows';
        const missing=answer.pages.filter(p=>!p.text.trim()).length;
        notice=(body.mode==='vision'?'在线识图未完成，已改用本机 OCR。':'已使用本机 OCR。')+
          (missing?missing+' 页未读出文字。':'')+'手写可能漏字或错位，请核对每一页。';
      } catch(error) {
        aborted();
        if(error.name==='AbortError'||error.code==='ABORTED') throw error;
        method='manual';
        result=inspectReview({text:''});
        notice='识图未完成，原图已保留。可重试 AI 或对照原图补录。';
      }
    }
  }
  aborted();
  const manual=method==='windows'||method==='manual';
  if (manual && resultsOnly) notice+='本机没有筛选结果栏，请自行检查整页。';
  return {id:randomUUID(),version:1,pages,history:[],original:result.text,resultsOnly:resultsOnly&&!manual,
    requestedResultsOnly:resultsOnly,notes,method,notice,...result};
}

// A text fallback is only allowed before the first completed batch. Never
// repeat a partially applied operation, a cancelled task or a provider refusal.
export function textFallback(client,alternate) {
  const out={...client};
  for(const key of ['structureDetailed','organizeDetailed','organize','chatRevise','reviewImage']) {
    if(typeof client[key]!=='function')continue;
    out[key]=async(input,options={})=>{
      if(key==='reviewImage' && input.pages) return client[key](input,options);
      let committed=false;
      const settings={...options,onProgress:async event=>{
        if(event.type==='batch_done')committed=true;
        await options.onProgress?.(event);
      }};
      try {return await client[key](input,settings);}
      catch(e) {
        if(committed||options.signal?.aborted||options.resumeFrom||!canRetry(e)) throw e;
        const other=await alternate();
        if(options.signal?.aborted)throw e;
        await options.onProgress?.({type:'provider_fallback'});
        if(options.signal?.aborted)throw e;
        return other[key](input,options);
      }
    };
  }
  return out;
}
