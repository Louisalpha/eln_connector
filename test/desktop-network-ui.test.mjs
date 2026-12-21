import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {parseHtml} from '../src/ineln-view.mjs';

const source = await readFile(new URL('../ui/network-ai.js', import.meta.url), 'utf8');
const page = parseHtml(await readFile(new URL('../ui/index.html', import.meta.url), 'utf8'));
const initial = 'https://console.cfff.fudan.edu.cn/token/v1';
const external = 'https://service.invalid/project/v1';
const key = 'fictional-test-credential';
const saved = {saved:true, available:true, baseUrl:initial, model:'deepseek-v4-flash',
  visionModel:'test/vision:2', reasoningEffort:'high'};

// Isolated DOM and events only. No API requests, browser storage or credentials.
function form(standalone = true) {
  const fields = new Map(), events = new Map();
  class Field {
    value = '';
    replaceChildren(...children) { this.children = children; }
    setAttribute(name, value) { this[name] = value; }
    removeAttribute(name) { delete this[name]; }
    input(value) { this.value = value; (this.oninput || this.onchange)(); }
  }
  function collect(node) {
    if (node.attrs?.id) fields.set(node.attrs.id, Object.assign(new Field(), node.attrs));
    node.children?.forEach(collect);
  }
  collect(page);
  const $ = name => fields.get(name);
  const root = {toggleAttribute(name, value) { this[name] = value; }};
  const create = runInNewContext(source.replace(/^export /gm, '') + '\ncreateNetworkSettings', {
    URL, document:{documentElement:root, createElement:()=>new Field()},
    addEventListener:(name, handler)=>events.set(name, handler),
  });
  const ui = create({$, standalone});
  return {$, ui, root, hide:events.get('pagehide')};
}

test('a desktop HTTPS credential never becomes a WorkBuddy service on the same machine', () => {
  const {$, ui} = form(false);
  ui.keyStatus({...saved, baseUrl:external}, true);
  assert.equal($('aiBase').value, '');
  assert.equal(ui.description(), 'WorkBuddy');
  $('aiBase').input(external);
  assert.equal($('storedKey').hidden, true);
  assert.equal($('aiModel').value, '');
  assert.throws(()=>ui.config('models'), /Key/);
});

test('desktop starts with an editable HTTPS address and one explicit, repeatable activation', () => {
  const {$, ui, root, hide} = form();
  ui.keyStatus({saved:false, available:true}, true);
  assert.equal($('aiBase').value, initial);
  assert.equal($('aiKey').type, 'password');
  assert.equal($('rememberKey').hidden, true);
  assert.equal($('useCustomApi').textContent, '保存并继续');
  assert.equal($('useCustomApi')['aria-pressed'], undefined);
  assert.equal(ui.description(), '未设置 AI');
  assert.throws(ui.config, /设置 AI/);
  assert.throws(ui.activate, /Key/);
  $('aiKey').input(key);
  assert.deepEqual({...ui.config('enable')}, {
    enabled:true, campusOnly:true, baseUrl:initial, apiKey:key, model:'', reasoningEffort:'auto',
  });
  assert.equal(ui.active(), false);
  assert.ok(ui.activate() && ui.activate());
  assert.equal(root['data-custom-api'], true);
  assert.equal(ui.config().apiKey, key);
  hide();
  assert.equal($('aiKey').value, '');
  assert.equal(ui.active(), false);
});

test('desktop restores text, image and effort for the saved address alone', () => {
  const {$, ui} = form();
  ui.keyStatus(saved, true);
  const expected = {enabled:true, campusOnly:true, baseUrl:initial, useSavedKey:true,
    model:saved.model, visionModel:saved.visionModel, reasoningEffort:'high'};
  assert.deepEqual({...ui.config()}, expected);
  assert.equal($('storedKey').hidden, false);
  assert.equal($('aiKey').value, '');
  assert.equal($('aiEffort').value, 'high');
  $('aiBase').input(external);
  assert.equal(ui.active(), false);
  assert.equal($('aiModel').value, '');
  assert.equal($('aiVisionModel').value, '');
  assert.equal($('aiEffort').value, 'auto');
  assert.throws(()=>ui.config('models'), /Key/);
  $('aiKey').input(key);
  $('aiModel').input('vendor/text');
  $('aiVisionModel').input('vendor/image');
  ui.activate();
  $('aiBase').value = initial; // No input event.
  assert.throws(ui.config, /设置 AI/);
  assert.equal($('aiKey').value, '');
  assert.deepEqual({...ui.config('enable')}, expected);
  $('aiEffort').input('none');
  $('aiVisionModel').input('test/other');
  assert.equal(ui.config('enable').reasoningEffort, 'none');
  assert.equal(ui.config('enable').visionModel, 'test/other');
  ui.keyStatus({saved:false, available:true});
  assert.throws(()=>ui.config('enable'), /Key/);
  assert.equal(ui.active(), false);
});

test('desktop can list models before choosing an ID and reopen a remembered HTTPS service without the secret', () => {
  const {$, ui} = form();
  $('aiBase').input('HTTPS://SERVICE.invalid:443/project/');
  $('aiKey').input(key);
  const base = {enabled:true, provider:'external', baseUrl:external};
  assert.deepEqual({...ui.config('models')}, {...base, apiKey:key, model:'', visionModel:''});
  assert.throws(ui.activate, /文字模型/);
  const model = 'vendor/text:2', visionModel = '@vendor/image';
  ui.modelsList([model, visionModel], model);
  assert.equal(ui.config('enable').visionModel, model);
  $('aiVisionModel').input(visionModel);
  assert.deepEqual({...ui.config('enable')}, {...base, apiKey:key, model, visionModel});
  const status = {saved:true, available:true, baseUrl:external, model, visionModel};
  ui.keyStatus(status);
  assert.equal($('aiKey').value, '');
  assert.equal($('enterKey').hidden, true);
  ui.activate();
  const restored = {...base, useSavedKey:true, model, visionModel};
  assert.deepEqual({...ui.config()}, restored);
  const next = form();
  next.ui.keyStatus(status, true);
  assert.deepEqual({...next.ui.config()}, restored);
  assert.equal(next.ui.description(), 'service.invalid');
  assert.equal(next.$('aiKey').value, '');
  next.$('aiBase').input('https://service.invalid/another/v1');
  assert.equal(next.$('storedKey').hidden, true);
  assert.equal(next.$('aiModel').value, '');
  assert.equal(next.$('aiVisionModel').value, '');
  assert.equal(next.$('apiModels').children.length, 0);
  assert.throws(()=>next.ui.config('models'), /Key/);
  next.$('aiBase').input(external);
  assert.equal(next.ui.active(), false);
  assert.deepEqual({...next.ui.config('enable')}, restored);
});

test('desktop keeps incomplete, temporary and legacy HTTP services inactive until explicitly confirmed', () => {
  for (const status of [{...saved, temporary:true, available:false}, {...saved, baseUrl:initial.replace('https:', 'http:')}]) {
    const {$, ui} = form();
    ui.keyStatus(status, true);
    assert.equal(ui.active(), false);
    assert.equal($('aiBase').value, status.baseUrl);
    if (!status.temporary) assert.match($('addressHint').textContent, /HTTP.*未加密/);
    assert.throws(ui.config, /设置 AI/);
    ui.activate();
    assert.equal(ui.config().useSavedKey, true);
  }
  const {$, ui} = form();
  ui.keyStatus({saved:true, baseUrl:external, model:''}, true);
  assert.equal(ui.active(), false);
  assert.equal(ui.config('models').useSavedKey, true);
  assert.throws(()=>ui.config('enable'), /文字模型/);
  $('aiModel').input('text-1');
  ui.activate();
  assert.equal(ui.config().visionModel, 'text-1');
});

test('a late startup response cannot hide a newly entered Key, and invalid status URLs grant no access', () => {
  const {$, ui} = form();
  $('aiKey').input(key);
  $('aiModel').input('new-model');
  ui.keyStatus(saved, true);
  assert.equal(ui.active(), false);
  assert.equal($('aiKey').value, key);
  assert.equal(ui.config('enable').apiKey, key);
  assert.equal(ui.config('enable').model, 'new-model');
  for (const baseUrl of [undefined, 'http://service.invalid/v1', external+'?value=a', external+'/models']) {
    const other = form();
    other.ui.keyStatus({...saved, baseUrl}, true);
    assert.equal(other.ui.active(), false);
    assert.equal(other.$('storedKey').hidden, true);
    assert.throws(()=>other.ui.config('models'), /Key/);
  }
});
