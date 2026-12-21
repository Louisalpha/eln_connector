import http from 'node:http';
import https from 'node:https';

export class AiError extends Error {
  constructor(message, code = 'AI_ERROR') { super(message); this.name = 'AiError'; this.code = code; }
}

export const maxResponse = 4 * 1024 * 1024;
export function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

// The two campus deployments accept different controls. Do not guess a field
// for another model, or send an override when following the server default.
export const reasoningChoices = Object.freeze(['auto','none','low','high','max']);
export function reasoningOptions(model, effort) {
  if (effort==='auto' || !reasoningChoices.includes(effort)) return {};
  if (model==='deepseek-v4-flash') {
    return {chat_template_kwargs:effort==='none' ? {thinking:false} : {thinking:true,reasoning_effort:effort}};
  }
  if (model==='glm-5.3-flash' && effort!=='none') return {reasoning_effort:effort};
  return {};
}

// Tie an explicit setting to a review task even if a gateway ignores the
// corresponding template parameter.
export function withReasoning(payload, effort) {
  const options=reasoningOptions(payload.model,effort);
  if (!Object.keys(options).length) return {...payload};
  const focus={
    none:'直接返回要求的结果。',
    low:'简要判断主要语义，核对必填字段后返回结果。',
    high:'结合上下文复核时态、否定和指代，检查遗漏或重复后返回结果。',
    max:'仔细检查上下文、时态、否定和容易混淆的解释，再独立复核每个原文编号及资料依据，最后只返回要求的结果。',
  }[effort];
  return {...payload,...options,messages:payload.messages.map((m,i)=>i===0 && m.role==='system'
    ? {...m,content:m.content+'\n'+focus}:m)};
}

// Provider errors may quote the document, credentials or model name. Only a
// fixed diagnostic is allowed to leave this function.
export const maxAutoWaitMs = 60000;
function retryDelay(value) {
  if (typeof value !== 'string' || !value.trim()) return;
  const ms = /^\d+(?:\.\d+)?$/.test(value.trim()) ? Math.ceil(Number(value) * 1000) : Date.parse(value) - Date.now();
  if (Number.isFinite(ms)) return Math.max(0,ms);
}
function retryHint(error,details) {
  for (const item of [error,details]) {
    for (const [key,multiplier] of [['retry_after_ms',1],['retry_after',1000]]) {
      const value=item?.[key];
      if ((typeof value==='number' || typeof value==='string') && /^\d+(?:\.\d+)?$/.test(String(value))) {
        const ms=Math.ceil(Number(value)*multiplier);
        if (Number.isSafeInteger(ms)) return ms;
      }
    }
  }
}

const filtered = (prefix='') => new AiError(prefix+'服务的内容审核拒绝了本批请求。','FILTERED');
const filterCode = value => typeof value==='string' &&
  /^(?:content[_ -]?filter(?:ed)?|content[_ -]?policy[_ -]?violation|responsibleaipolicyviolation|refusal)$/i.test(value.trim());
function refusalMessage(message) {
  const value=message?.refusal;
  return value===true || typeof value==='string' && Boolean(value.trim()) || filterCode(value?.code) ||
    Array.isArray(message?.content) && message.content.some(part=>part?.type==='refusal');
}
// Inspect only protocol fields. A successful reply may itself discuss policy,
// quote an error object, or include the word "refusal" in its ordinary text.
function explicitRefusal(envelope, httpError=false) {
  const choice=envelope?.choices?.[0];
  const error=envelope?.error ?? choice?.error ?? envelope;
  if ([error?.code,error?.type,error?.innererror?.code,error?.inner_error?.code,choice?.finish_reason].some(filterCode) ||
      refusalMessage(choice?.message) || refusalMessage(choice?.delta) || refusalMessage(envelope?.message)) return true;
  if (!httpError && !envelope?.error && !choice?.error) return false;
  const detail=typeof error==='string' ? error : error?.message ?? error?.detail;
  return typeof detail==='string' && /\b(?:content_filter|content_policy_violation)\b|内容审核|内容过滤/i.test(detail.slice(0,8192));
}

export function providerError(status, raw, retryAfter) {
  const details = parseJson(raw);
  const prefix = 'AI 服务返回 HTTP ' + status + '。';
  if (explicitRefusal(details ?? raw,true)) return filtered(prefix);
  const error = details?.error ?? details;
  const reason = typeof error?.message === 'string' ? error.message : typeof error?.detail === 'string' ? error.detail : raw;
  const info = [error?.code, error?.type, error?.param, reason].filter(s=>typeof s==='string').join(' ').slice(0,8192);
  const quota = /insufficient[_ ]quota|quota[_ ](?:exceeded|exhausted|depleted|insufficient)|(?:exceeded|exhausted) (?:your |the )?(?:current |available )?quota|(?:weekly|monthly|daily).{0,45}(?:limit|quota).{0,25}(?:reach|exceed|exhaust)|(?:reach|exceed|exhaust).{0,45}(?:weekly|daily|monthly).{0,20}(?:limit|quota)|insufficient[_ ]balance|(?:余额|额度|配额|余量).{0,12}(?:不足|用尽|耗尽|用完|超限|为\s*0)|(?:本周|每周|一周|周累计|周度|当周|本月|今日).{0,55}(?:耗尽|用尽|用完|达到|超出|超过|上限)|(?:超过|超出|达到).{0,30}(?:本周|每周|一周|周限额|周上限|周配额)/i.test(info);
  if (status===402 || quota && [400,403,429].includes(status)) {
    return new AiError(prefix+'服务报告可用额度不足，已停止重试。请核对剩余额度和重置时间，恢复后再继续。','QUOTA');
  }
  if (status === 429 || status === 400 && /rate_limit_exceeded|too many requests|请求过于频繁|每分钟.{0,16}(?:超|上限)/i.test(info)) {
    const waitMs = retryDelay(retryAfter) ?? retryHint(error,details);
    const hint = waitMs>maxAutoWaitMs ? '服务建议至少等待 '+Math.ceil(waitMs/1000)+' 秒后再继续。' : '请稍后重试。';
    const err = new AiError(prefix + '请求受到限流。'+hint+'若持续出现，请检查服务额度。','RATE_LIMIT');
    if (waitMs!==undefined) err.waitMs = waitMs;
    return err;
  }
  if (status===401 || status===403) return new AiError(prefix+'请检查 API Key 是否有效、模型权限及网络访问范围。','AUTH');
  if (status===404 || [400,422].includes(status) && /model_not_found|no such model|unknown model|invalid model|model.{0,80}(?:not found|does not exist|unavailable)|模型.{0,20}(?:不存在|无权限|未开放)/i.test(info))
    return new AiError(prefix+'未找到可用模型或接口。请刷新模型列表，核对模型 ID 和服务地址。','INVALID_MODEL');
  if ([408,500,502,503,504,529].includes(status)) {
    const error=new AiError(prefix+'推理服务暂时不可用，请稍后继续当前批次。','UPSTREAM');
    error.waitMs=retryDelay(retryAfter);
    return error;
  }
  if ([400,413,422].includes(status)) {
    if (status === 413 || /context_length_exceeded|maximum context length|context window|context length.{0,40}(exceed|limit)|max(?:imum)?[_ ](?:model|input)[_ ](?:length|len|tokens)|too many (?:input )?tokens|(?:prompt|input).{0,50}(?:too long|longer than|exceed)|上下文.{0,12}(?:超|长)|输入.{0,16}(?:过长|超出|超过)|超出.{0,20}(?:上下文|最大长度)/i.test(info))
      return new AiError(prefix + '输入超出服务长度限制，可缩短单个长段、表格或整理规范。','CONTEXT_LIMIT');
    if (/unsupported|not supported|does not support|only.{0,20}supported|unknown parameter|unrecognized|extra inputs are not permitted|not allowed|not permitted|不支持|invalid (?:value|parameter)|must be one of|input should be/i.test(info)) {
      if (/\b(?:reasoning_effort|chat_template_kwargs|enable_thinking|thinking)\b/i.test(info)) return new AiError(prefix+'当前接口不接受这一思考设置。','EFFORT');
      if (/\b(?:tools?|tool_choice|tool_calls?|function calling)\b/i.test(info)) return new AiError(prefix+'当前接口不支持工具调用。','TOOLS');
      if (/\btemperature\b/i.test(info)) return new AiError(prefix + '模型不接受指定的 temperature 参数。','TEMPERATURE');
      if (/\bstream(?:ing)?\b/i.test(info)) return new AiError(prefix + '模型不接受流式响应参数。','STREAM');
    }
    return new AiError(prefix + '服务拒绝了本批请求，未识别出具体原因。已停止重复发送，请核对模型 ID、地址和整理规范。','BAD_REQUEST');
  }
  return new AiError(prefix + '请检查服务设置或 API Key。');
}

export async function readResponse(url, pinned, apiKey, payload, signal, refresh, delta, onStatus) {
  const headers = {Accept: payload ? 'text/event-stream, application/json' : 'application/json'};
  if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
  const body = payload === undefined ? null : Buffer.from(JSON.stringify(payload));
  if (body) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = body.length;
  }
  const response = await new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    // Keep the original Host/TLS name. The socket's lookup always returns the verified address(es).
    // Native http(s) never follows a redirect. Every 3xx is treated as redirect: 'error'.
    const requestOptions = {
      headers, method: body ? 'POST' : 'GET', agent: false, signal,
      autoSelectFamily: pinned.length > 1,
      lookup: (_host, options, callback) => {
        if (typeof options === 'function') return options(null, pinned[0].address, pinned[0].family);
        if (options?.all) return callback(null, pinned.map(record => ({ ...record })));
        return callback(null, pinned[0].address, pinned[0].family);
      },
    };
    if (pinned.length === 1) requestOptions.family = pinned[0].family;
    const request = transport.request(url, requestOptions, resolve);
    request.on('error', reject);
    request.end(body);
  });
  refresh();
  try {
    if (response.statusCode !== 200) {
      let raw = '';
      // Some gateways wrap an explicit rejection in an otherwise retryable
      // status. Inspect a bounded diagnostic before deciding to retry.
      if (response.statusCode>=400 && response.statusCode<600) {
        response.setEncoding('utf8');
        for await (const chunk of response) {
          refresh();
          raw += chunk.slice(0,8192 - raw.length);
          if (raw.length >= 8192) break;
        }
      }
      const error = providerError(response.statusCode, raw, response.headers['retry-after']);
      onStatus(response.statusCode,error.code);
      throw error;
    }
    onStatus(response.statusCode);
    const eventStream = /^text\/event-stream\b/i.test(response.headers['content-type'] || '');
    response.setEncoding('utf8');
    let pending = '', finished = false, received = 0, stream;
    function inferenceError(envelope) {
      const error = envelope.error ?? envelope;
      const reason = JSON.stringify(error).slice(0,8192);
      const status = [error?.status, error?.status_code, error?.code, envelope.status, envelope.status_code, envelope.code].map(Number)
        .find(value => Number.isInteger(value) && value >= 400 && value <= 599) ??
        (/rate_limit|insufficient_quota|too many requests/i.test(reason) ? 429 :
          /context_length_exceeded|invalid_request_error|unsupported_parameter/i.test(reason) ? 400 : undefined);
      if (!status) return new AiError('AI 推理服务报告错误，请检查模型状态。','INFERENCE');
      const failure = providerError(status,reason,response.headers['retry-after']);
      failure.inferenceError = true;
      failure.message = failure.message.replace('AI 服务返回 HTTP ','AI 推理在响应中报告错误 ');
      onStatus(status,failure.code,true);
      return failure;
    }
    function checkEnvelope(parsed) {
      if (explicitRefusal(parsed)) throw filtered();
      if (parsed?.error || (!parsed?.choices && Number(parsed?.code ?? parsed?.status)>=400)) throw inferenceError(parsed);
      const reason=parsed?.choices?.[0]?.finish_reason;
      if (reason==='length' || reason==='max_tokens') throw new AiError('模型输出达到长度上限，本批内容不完整。','OUTPUT_LIMIT');
      if (reason==='error') throw inferenceError(parsed.choices[0]);
      if (reason==='stop' || reason==='tool_calls') finished=true;
    }
    const incomplete = () => new AiError('模型回复中途断开，本批未应用，可从当前批继续。','INCOMPLETE_STREAM');
    async function line(value) {
      if (!value.startsWith('data:')) return;
      const data = value.slice(5).trim();
      if (!data) return;
      if (data === '[DONE]') {
        if (!delta) throw incomplete();
        return true;
      }
      const parsed = parseJson(data);
      if (!parsed) throw incomplete();
      checkEnvelope(parsed);
      // A gateway may stream an error even for non-streaming image requests.
      // Inspect it, but never accept a stream as a complete JSON document.
      await delta?.(parsed.choices?.[0]?.delta ?? parsed.choices?.[0]?.message ?? {});
    }
    for await (const chunk of response) {
      refresh();
      received += chunk.length;
      pending += chunk;
      // Gateways sometimes keep the original response type after replacing
      // an answer with a JSON error, or omit it on a streamed rejection.
      if (stream===undefined) {
        const start=pending.slice(0,64).trimStart();
        if (start.startsWith('{') || start.startsWith('[')) stream=false;
        else if (start && (eventStream || /^(?:data|event|id|retry)?:/.test(start))) stream=true;
        else if (start.length>=6 || pending.length>=64) stream=eventStream;
      }
      if (received > maxResponse * (stream && delta ? 8 : 1)) throw new AiError('模型响应超出本机处理上限。','OUTPUT_LIMIT');
      if (stream) {
        let end;
        while ((end = pending.indexOf('\n')) >= 0) {
          const done = await line(pending.slice(0, end));
          if (done === true) return true;
          pending = pending.slice(end + 1);
        }
      }
      if (pending.length > maxResponse) throw new AiError('模型响应超出本机处理上限。','OUTPUT_LIMIT');
    }
    if (!stream) {
      const parsed = parseJson(pending);
      if (!parsed) throw incomplete();
      checkEnvelope(parsed);
      return parsed;
    }
    if ((pending && await line(pending) === true) || (finished && delta)) return true;
    throw incomplete();
  } finally { response.destroy(); }
}
