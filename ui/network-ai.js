// Only the server can access a remembered Key. The standalone app restores
// its own HTTPS service. WorkBuddy keeps its window-only opt-in.
export function createNetworkSettings({$, onChange, standalone = false}) {
  const defaults = ['https://console.cfff.fudan.edu.cn/token/v1', 'http://console.cfff.fudan.edu.cn/token/v1'];
  const presets = ['deepseek-v4-flash', 'glm-5.3-flash'];
  const address = $('aiBase'), key = $('aiKey'), model = $('aiModel'), vision = $('aiVisionModel');
  const effort = $('aiEffort'), enabled = $('useCustomApi');
  const id = value => typeof value === 'string' && /^[a-zA-Z0-9_.:/@+-]{1,200}$/.test(value);
  if (standalone) {
    if (!address.value) address.value = defaults[0];
    enabled.textContent = '保存并继续';
    enabled.removeAttribute?.('aria-pressed');
  }
  let observed = address.value, active = false, revision = 0;
  let saved = '', savedModel = '', temporary = false, canSave = false;
  let savedVision = '', savedEffort = 'auto';
  const option = (value, label = value) => {
    const item = document.createElement('option');
    item.value = value;
    item.textContent = label;
    return item;
  };
  function feedback(text = '', error = false) {
    $('apiNotice').textContent = text;
    $('apiNotice').className = error ? 'warning' : 'hint';
  }
  // Only translate known legacy service errors. User text, model output and
  // progress events are never passed through this table.
  const errors = new Map([
    ['未找到可用于追问的校内模型。', '未找到可用于追问的文字模型。'],
    ['请先配置校内服务和 Key。', '请先设置 API 地址和 Key。'],
    ['校内模型未返回有效的图片核对结果，请重试或手动核对。', '图片模型未返回有效结果，请重试或手动核对。'],
    ['外部模型未返回有效的图片核对结果，请重试或手动核对。', '图片模型未返回有效结果，请重试或手动核对。'],
    ['已保存的 Key 仅限原校内地址。请切回保存时的地址。', '请切回保存此 Key 时的地址。'],
    ['无法解密校内 Key。请重新填写，或清除后再保存。', '无法解密已保存的 Key。请重新填写，或清除后再保存。'],
    ['请输入有效的校内 API Key。', '请输入有效的 API Key。'],
    ['校内 Key 的加密存储不可用。请在本次使用时填写。', 'API Key 的加密存储不可用。请在本次使用时填写。'],
  ]);
  const errorText = text => errors.get(text) ?? text;

  // Validate the raw input before URL normalization. The server independently
  // checks the endpoint and DNS. The old HTTP exception stays exact, including
  // its scheme, host, port and path. No credential may follow a changed URL.
  function endpoint(value = address.value) {
    const raw = value.trim();
    if (!raw) throw Error('请填写 API 基础地址。');
    const match = /^https?:\/\/(\[::1\]|[a-z0-9.-]+)(?::([1-9]\d{0,4}))?(\/[a-z0-9_./-]*)?$/i.exec(raw);
    let url;
    try { url = new URL(raw); } catch { /* never echo the entered string */ }
    const route = (match?.[3] || '').replace(/\/$/, '');
    const blocked = url && /^\d+(?:\.\d+){3}$/.test(url.hostname) && /^(?:0\.|169\.254\.|(?:22[4-9]|2[3-5]\d)\.)/.test(url.hostname);
    if (!url || !match || raw.length > 512 || url.hostname !== match[1].toLowerCase() ||
        (url.hostname !== '[::1]' && !url.hostname.split('.').every(part =>
          /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) ||
        blocked || match[3]?.includes('//') || route.split('/').some(part => part === '..' || part === '.') ||
        /\/(?:chat\/completions|completions|models|responses)$/i.test(route)) {
      throw Error('请填写 API 基础地址，省略密钥、参数和具体接口。');
    }
    const baseUrl = url.origin + (route.endsWith('/v1') ? route : route + '/v1');
    if (baseUrl.length > 512) throw Error('API 基础地址过长。');
    const known = defaults.includes(baseUrl);
    if (!known && url.protocol !== 'https:') throw Error('此地址需要 HTTPS。');
    if (url.hostname === new URL(defaults[0]).hostname && (!known || route !== new URL(baseUrl).pathname)) {
      throw Error('请从地址建议中选择此服务的完整地址。');
    }
    return {baseUrl, known, host: url.host, insecure: url.protocol === 'http:'};
  }
  function destination() {
    try { return endpoint(); } catch { return undefined; }
  }
  function addresses(values = []) {
    const items = new Set(standalone ? [defaults[0]] : defaults);
    if (standalone && saved) items.add(saved);
    for (const value of values) {
      try {
        const target = endpoint(value);
        if (!standalone || !target.insecure) items.add(target.baseUrl);
      } catch { /* ignore unsupported suggestions */ }
    }
    $('apiAddresses').replaceChildren(...[...items].map(value => option(value)));
  }
  function updateEffort(previous = effort.value) {
    const value = model.value.trim();
    const choices = [['auto', '自动']];
    const selectable = destination()?.known && (!value || presets.includes(value));
    if (selectable && value === presets[0]) choices.push(['none', '关闭']);
    if (selectable) choices.push(['low', '低'], ['high', '高'], ['max', '最高']);
    effort.replaceChildren(...choices.map(([code, label]) => option(code, label)));
    effort.value = choices.some(([code]) => code === previous) ? previous : 'auto';
    effort.disabled = !selectable;
    $('effortField').hidden = !selectable;
  }
  function modelsList(values, selected = model.value.trim(), previousEffort = effort.value) {
    const ids = [...new Set(values.filter(id))];
    $('apiModels').replaceChildren(...ids.map(value => option(value)));
    model.value = id(selected) ? selected : '';
    updateEffort(previousEffort);
    return ids.length;
  }
  function addressModels(target) {
    const stored = saved && target?.baseUrl === saved;
    const selected = stored ? savedModel : '';
    vision.value = stored ? savedVision : '';
    const choices = target?.known ? presets : [];
    const strength = stored ? savedEffort : 'auto';
    modelsList([...choices, selected, vision.value], selected, standalone ? strength : effort.value);
  }
  function checkAddress() {
    if (observed === address.value) return;
    const hadKey = Boolean(key.value);
    observed = address.value;
    key.value = '';
    active = false;
    revision++;
    addressModels(destination());
    if (hadKey) feedback('地址已更改，输入的 Key 已清空。');
    return true;
  }
  function config(purpose = 'use') {
    if (checkAddress()) refresh();
    if (purpose === 'use' && !active) throw Error(standalone
      ? '请先设置 AI 服务，确认后点“保存并继续”。' : '请在“更多”中启用自选 API。投递仍由 WorkBuddy 整理。');
    const {baseUrl, known} = endpoint();
    const useSavedKey = saved === baseUrl;
    const apiKey = useSavedKey ? '' : key.value.trim();
    if (!useSavedKey && (!/^[\x21-\x7e]{1,8192}$/.test(apiKey) || /[\r\n]/.test(key.value))) throw Error('请填写此地址对应的 API Key。');
    const name = model.value.trim(), image = vision.value.trim();
    if (apiKey && [baseUrl, name, image].some(item => item.includes(apiKey))) throw Error('Key 只能填写在专用输入框中。');
    if ((name && !id(name)) || (!known && !name && purpose !== 'models')) throw Error('请填写文字模型 ID，或先读取模型列表。');
    if (image && !id(image)) throw Error('请检查图片模型 ID。');
    const credential = useSavedKey ? {useSavedKey: true} : {apiKey};
    if (!known) return {provider: 'external', enabled: true, baseUrl, ...credential, model: name, visionModel: image || name};
    return {enabled: true, campusOnly: true, baseUrl, model: name, reasoningEffort: effort.value || 'auto',
      ...(image ? {visionModel: image} : {}), ...credential};
  }
  function description() {
    if (checkAddress()) refresh();
    if (!active) return standalone ? '未设置 AI' : 'WorkBuddy';
    const service = destination();
    return service ? service.host : '自选 API';
  }
  function keyHint(stored, known) {
    if (stored) return temporary ? '只在此窗口使用，原配置文件保持不变。' : '仅在地址完全匹配时使用已加密保存的 Key。';
    if (saved) return '此地址不会使用已保存的其他 Key。';
    if (standalone) return canSave ? '记住时仅在此设备上加密保存，换地址会清空输入。' : '只在本次使用，换地址会清空输入。';
    return known && canSave ? '选择“记住”将按当前系统账号加密保存。换地址会清空输入。'
      : '输入的 Key 只在此窗口使用，换地址或停用时清空。';
  }
  function refresh() {
    checkAddress();
    document.documentElement?.toggleAttribute('data-custom-api', active);
    const selected = destination(), known = selected?.known === true;
    const stored = selected?.baseUrl === saved;
    const insecure = selected?.insecure === true;
    if (standalone) {
      $('apiState').textContent = active ? '已启用' : stored ? '未启用' : '未设置 AI';
    } else {
      $('apiState').textContent = active ? '本窗口已启用' : '未启用';
      enabled.textContent = active ? '本窗口停用' : '本窗口启用';
      enabled.setAttribute('aria-pressed', String(active));
    }
    $('imageHttp').hidden = !active || !insecure;
    $('addressHint').className = insecure ? 'warning' : 'hint';
    $('addressHint').textContent = insecure
      ? 'HTTP 传输未加密，正文、图片和 API Key 均可能被截获。请仅在获准且可信的网络中使用。'
      : '使用兼容 OpenAI 的基础地址，无需填写 /chat/completions。';
    $('storedKey').hidden = !stored;
    $('enterKey').hidden = stored;
    $('keySource').textContent = temporary ? '已从本机文件载入' : '本机已记住';
    $('forgetKey').textContent = temporary ? '本次不用' : '忘记';
    $('clearApiKey').disabled = !key.value;
    $('rememberKey').hidden = standalone || !known || !canSave || stored;
    $('keyInfo').textContent = keyHint(stored, known);
    model.placeholder = known ? '留空时自动选择' : '输入模型 ID 或读取列表';
    vision.placeholder = known ? '留空时使用默认图片模型' : '留空时使用文字模型';
  }
  function changed() {
    revision++;
    refresh();
    onChange?.();
  }
  function keyStatus(result, restore = false) {
    // A late startup reply must not hide a new Key, even if the user is
    // already editing the same URL that was saved last time.
    if (standalone && restore && (revision || key.value || address.value !== observed)) return;
    temporary = result.temporary === true;
    canSave = result.available !== false && !temporary;
    saved = result.saved && defaults.includes(result.baseUrl) ? result.baseUrl : '';
    if (standalone && result.saved && typeof result.baseUrl === 'string') {
      try { saved = endpoint(result.baseUrl).baseUrl; } catch { saved = ''; }
    }
    savedModel = saved && id(result.model) ? result.model : '';
    savedVision = standalone && saved && id(result.visionModel) ? result.visionModel : '';
    savedEffort = result.reasoningEffort || 'auto';
    if (restore && saved && revision === 0) {
      address.value = saved;
      if (!checkAddress()) addressModels(destination());
    }
    const current = destination();
    if (saved && current?.baseUrl === saved) {
      key.value = '';
      if (restore) {
        active = false;
        if (standalone && !temporary && !current.insecure) {
          try { config('enable'); active = true; }
          catch (error) { feedback(error.message, true); }
        }
      }
    } else if ((standalone || !saved) && !restore && !key.value) active = false;
    updateEffort();
    if (restore) refresh(); else changed();
  }
  function activate() {
    config('enable');
    if (!active) {
      active = true;
      feedback(standalone ? 'AI 服务已启用。' : '已在此窗口启用。');
      changed();
    }
    return true;
  }
  function toggle() {
    if (standalone || !active) return activate();
    active = false;
    key.value = '';
    feedback('已停用自选 API，输入的 Key 已清空。');
    changed();
    return active;
  }
  function edit() {
    feedback();
    if (!checkAddress()) updateEffort();
    if (!key.value.trim() && (!saved || saved !== destination()?.baseUrl)) active = false;
    changed();
  }
  address.oninput = address.onchange = edit;
  model.oninput = model.onchange = edit;
  vision.oninput = vision.onchange = edit;
  key.oninput = key.onchange = edit;
  effort.onchange = edit;
  $('clearApiKey').onclick = () => {
    key.value = '';
    edit();
    key.focus();
    feedback('已清空输入的 Key。');
  };
  globalThis.addEventListener?.('pagehide', () => {
    key.value = '';
    active = false;
    revision++;
    feedback();
    refresh();
  });
  addresses();
  modelsList(destination()?.known ? presets : []);
  refresh();
  return {activate, addresses, config, description, errorText, feedback, keyStatus, modelsList, refresh, toggle, updateEffort,
    active: () => active, revision: () => revision, temporary: () => temporary};
}
