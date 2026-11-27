import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { publishDocxHeadless } from '../src/ineln-headless-publisher.mjs';
import { runServer } from '../src/ineln-mcp-server.mjs';
import { components, expId, makeMock } from './fixtures/ineln-mock.mjs';

const testDirectory = fileURLToPath(new URL('.', import.meta.url));
const bundlePath = path.join(testDirectory, 'fictional-paper-lantern', 'bundle.json');
const bundle = {
  metadata: { title: 'Paper lantern', keywords: 'amber' },
  materialsRows: [['Paper', 'A', 'B', 'C', 'D', 'E']],
  media: [],
  procedureHtml: '<p>Fold.</p>',
  resultsHtml: '<p>Ready.</p>',
};
const hiddenFields = {
  project_id: '41',
  project_progress: '7',
  task_id: '52',
  company_id: '63',
};

function useMemoryBundle(t, content, files = new Map()) {
  t.mock.method(fs, 'stat', async () => ({
    isDirectory: () => false,
    isFile: () => true,
  }));
  t.mock.method(fs, 'realpath', async (file) => file);
  t.mock.method(fs, 'readFile', async (file, options) => {
    const absolute = path.resolve(testDirectory, file);
    if (files.has(absolute)) return Buffer.from(files.get(absolute));
    assert.equal(absolute, bundlePath);
    const json = JSON.stringify(content);
    return options ? json : Buffer.from(json);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

function withInputs(html, values) {
  const inputs = Object.entries(values)
    .map(([name, value]) => `<input name="${name}" value="${value}">`)
    .join('');
  return inputs + html;
}

function publish(mock, editResponse, { verify = true, reuseExistingImages = true, fetchImpl } = {}) {
  return publishDocxHeadless({
    expId,
    baseUrl: 'https://fiction.invalid',
    cookieHeader: 'demo=fictional-paper-lantern',
    bundlePath,
    verify,
    reuseExistingImages,
    fetchImpl: async (url, init) => {
      const request = new Request(url, init);
      const response = fetchImpl ? await fetchImpl(url, init) : await mock.handle(request);
      if (!editResponse || !response.headers.get('content-type')?.includes('json')) {
        return response;
      }
      const body = await response.clone().json();
      if (!editResponse(request, body)) return response;
      return Response.json(body, { status: response.status });
    },
  });
}

test('verified save returns status without echoing the title or keywords', async (t) => {
  useMemoryBundle(t, bundle);
  const mock = makeMock({ existing: true });
  const result = await publish(mock);
  assert.equal(result.saved, true);
  assert.equal(result.verified, true);
  for (const value of Object.values(bundle.metadata)) {
    assert.equal(JSON.stringify(result).includes(value), false);
  }
});

test('save preserves all four hidden fields supplied by the view', async (t) => {
  useMemoryBundle(t, bundle);
  const mock = makeMock({ existing: true });
  let suppliedView = false;
  const result = await publish(mock, (_request, body) => {
    if (typeof body.data?.contentHtml !== 'string') return false;
    body.data.contentHtml = withInputs(body.data.contentHtml, hiddenFields);
    suppliedView = true;
    return true;
  });
  assert.equal(suppliedView, true);
  for (const [name, value] of Object.entries(hiddenFields)) {
    assert.equal(String(mock.state.draft.base_data[name]), value, name);
  }
  assert.equal(result.verified, true);
});

test('save uses the selected project option and omits an unspecified task ID', async (t) => {
  useMemoryBundle(t, bundle);
  const mock = makeMock({ existing: true });
  const select = [
    '<select name="project_id">',
    '<option value="17">Origami</option>',
    '<option value="41" selected>Paper lanterns</option>',
    '</select>',
  ].join('');
  let suppliedSelect = false;
  const result = await publish(mock, (_request, body) => {
    if (typeof body.data?.contentHtml !== 'string') return false;
    body.data.contentHtml = select + body.data.contentHtml;
    suppliedSelect = true;
    return true;
  });
  assert.equal(suppliedSelect, true);
  assert.equal(String(mock.state.draft.base_data.project_id), '41');
  assert.equal(Object.hasOwn(mock.state.draft.base_data, 'task_id'), false);
  assert.equal(result.verified, true);
});

test('verification rejects a project ID changed after save', async (t) => {
  useMemoryBundle(t, bundle);
  const mock = makeMock({ existing: true });
  let changedReadback = false;
  await assert.rejects(() => publish(mock, (_request, body) => {
    if (typeof body.data?.contentHtml !== 'string') return false;
    const fields = { ...hiddenFields };
    if (mock.state.draft?.base_data) {
      fields.project_id = '42';
      changedReadback = true;
    }
    body.data.contentHtml = withInputs(body.data.contentHtml, fields);
    return true;
  }));
  assert.equal(changedReadback, true);
  assert.equal(String(mock.state.draft.base_data.project_id), hiddenFields.project_id);
});

test('editor verification rejects a heading silently flattened into body text', async t => {
  useMemoryBundle(t,{...bundle,procedureHtml:'<h3>Fold.</h3><p>Hold.</p>'});
  const mock = makeMock({existing:true});
  await assert.rejects(publish(mock,(request, body) => {
    if (request.method !== 'GET' || !body.data?.includes?.('<h3>')) return false;
    body.data = body.data.replace('<h3>Fold.</h3>', '<p>Fold.</p>');
    return true;
  }), /editor/);
});

test('saving from a wire view retains the existing editors’ link lists', async t => {
  useMemoryBundle(t,bundle);
  const mock = makeMock({existing:true,filePresent:false});
  const links = [{url:'/fictional/folds', label:'Paper fold'}];
  const result = await publish(mock, undefined, { fetchImpl: async (url,init) => {
    const req = new Request(url, init);
    if (!mock.state.draft && new URL(url).searchParams.get('r') === 'experiment/view-exp') {
      return Response.json({status:1,data:{edit:1,base_data:{experiment_id:expId,title:'Paper',keywords:''},
        module_data:components.map(m => ({info:{real_id:String(m.relay),name:m.title,component_id:m.id},
          data:m.type === 'editor_data' ? {html:'',links} : {}}))}});
    }
    return mock.handle(req);
  }});
  assert.equal(result.verified,true);
  for (const editor of mock.state.draft.module_data.filter(m => m.data.html)) assert.deepEqual(editor.data.links,links);
});

for (const [label, replacement, sameTarget] of [
  ['rejects a changed link destination with the same visible text', 'https://fiction.invalid/cuts', false],
  ['accepts a site-relative link to the same destination', '/folds', true],
]) {
  test(`verification ${label}`, async (t) => {
    const original = 'https://fiction.invalid/folds';
    useMemoryBundle(t, {
      ...bundle,
      procedureHtml: `<p><a href="${original}">Fold.</a></p>`,
    });
    const mock = makeMock({ existing: true });
    let changedHref = false;
    const attempt = publish(mock, (request, body) => {
      if (request.method !== 'GET' || typeof body.data !== 'string') return false;
      const changed = body.data.replace(/(\bhref\s*=\s*["'])([^"']+)(["'])/gi,
        (attribute, open, url, close) => {
          if (url !== original) return attribute;
          changedHref = true;
          return open + replacement + close;
        });
      if (changed === body.data) return false;
      body.data = changed;
      return true;
    });
    if (sameTarget) {
      assert.equal((await attempt).verified, true);
    } else {
      await assert.rejects(attempt);
    }
    assert.equal(changedHref, true);
    assert.ok(mock.state.draft?.base_data);
  });
}

test('image reuse checks the existing bytes and uploads the current local image when needed', async (t) => {
  const mediaPath = 'media/lantern.png';
  const imagePath = path.resolve(path.dirname(bundlePath), mediaPath);
  const imageUrl = '/images/lantern.png';
  const firstImage = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const secondImage = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNo+A8AAgIBgG5WixMAAAAASUVORK5CYII=', 'base64');
  const files = new Map([[imagePath, firstImage]]);
  useMemoryBundle(t, {
    ...bundle,
    media: [{ mediaPath, mimeType: 'image/png' }],
    procedureHtml: `<p>Fold.</p><img src="${mediaPath}">`,
  }, files);
  const mock = makeMock({ existing: true });
  const uploads = [];
  let storedImage;
  let failNextImageRead = false;
  const fetchImpl = async (url, init) => {
    const request = new Request(url, init);
    if (request.method === 'POST' && init.body instanceof FormData) {
      const uploadedFiles = [...init.body.values()].filter((value) => value instanceof Blob);
      assert.equal(uploadedFiles.length, 1);
      storedImage = Buffer.from(await uploadedFiles[0].arrayBuffer());
      uploads.push(storedImage);
      return Response.json({ state: 'SUCCESS', url: imageUrl });
    }
    if (request.method === 'GET' && new URL(request.url).pathname === imageUrl) {
      if (failNextImageRead) {
        failNextImageRead = false;
        return new Response(null, { status: 503 });
      }
      assert.ok(storedImage);
      return new Response(Uint8Array.from(storedImage), {
        headers: { 'content-type': 'image/png' },
      });
    }
    return mock.handle(request);
  };
  async function checkUpload(reuseExistingImages, expectedUploads) {
    const before = uploads.length;
    const result = await publish(mock, undefined, { reuseExistingImages, fetchImpl });
    assert.equal(result.saved, true);
    assert.equal(result.verified, true);
    assert.equal(uploads.length - before, expectedUploads);
    assert.deepEqual(storedImage, files.get(imagePath));
  }
  await checkUpload(false, 1);
  await checkUpload(true, 0);
  files.set(imagePath, secondImage);
  await checkUpload(true, 1);
  failNextImageRead = true;
  await checkUpload(true, 1);
  assert.equal(failNextImageRead, false);
  assert.deepEqual(uploads, [firstImage, secondImage, secondImage]);
});

for (const [label, savedBeforeDisconnect, verify] of [
  ['after the server stores the draft', true, true],
  ['before the server stores the draft', false, true],
  ['after storage with verification disabled', true, false],
]) {
  test(`disconnect ${label} sends exactly one save request`, async (t) => {
    useMemoryBundle(t, bundle);
    const mock = makeMock({ existing: true });
    let saveRequests = 0;
    let requestsAfterSave = 0;
    const fetchImpl = async (url, init) => {
      const request = new Request(url, init);
      if (request.method === 'POST' && init.body instanceof URLSearchParams && init.body.has('tempData')) {
        saveRequests += 1;
        if (savedBeforeDisconnect) await mock.handle(request);
        throw new TypeError('Fictional connection closed');
      }
      if (saveRequests > 0) requestsAfterSave += 1;
      return mock.handle(request);
    };
    const attempt = publish(mock, undefined, { verify, fetchImpl });
    if (verify && savedBeforeDisconnect) {
      const result = await attempt;
      assert.equal(result.saved, null);
      assert.equal(result.verified, true);
      assert.equal(result.receiptConfirmed, false);
    } else {
      await assert.rejects(attempt, /unconfirmed/i);
    }
    assert.equal(saveRequests, 1);
    if (!verify) assert.equal(requestsAfterSave, 0);
  });
}

async function callDraftSave(receive) {
  let saves = 0;
  const client = {
    viewExperiment: async () => ({
      status: 1,
      data: { base_data: { exp_id: '401' }, module_data: [] },
    }),
    saveExperimentDraft: async () => {
      saves += 1;
      return receive();
    },
  };
  const request = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'eln_save_draft',
      arguments: { exp_id: '401', payload: { base_data: { exp_id: '401' }, module_data: [] } },
    },
  };
  let wire = '';
  const output = new Writable({
    write(chunk, _encoding, done) {
      wire += chunk.toString();
      done();
    },
  });
  await runServer({ input: Readable.from([JSON.stringify(request) + '\n']), output, client });
  assert.equal(saves, 1);
  return JSON.parse(wire).result;
}

test('low-level draft save rejects a receipt for a different record and omits record IDs', async () => {
  const result = await callDraftSave(() => ({ status: 1, data: { exp_id: '402' } }));
  assert.equal(result.isError, true);
  assert.equal(/\b(?:401|402)\b/.test(JSON.stringify(result)), false);
});

test('low-level draft save accepts a success receipt without an ID and does not claim verification', async () => {
  const result = await callDraftSave(() => ({ status: 1 }));
  assert.notEqual(result.isError, true);
  const report = result.structuredContent ?? JSON.parse(result.content[0].text);
  assert.equal(report.saved, true);
  assert.equal(report.verified, false);
});

test('low-level draft save reports a transport failure', async () => {
  const result = await callDraftSave(() => { throw new TypeError('Fictional connection closed'); });
  assert.equal(result.isError, true);
});

test('low-level draft save reports a missing receipt', async () => {
  const result = await callDraftSave(() => undefined);
  assert.equal(result.isError, true);
});
