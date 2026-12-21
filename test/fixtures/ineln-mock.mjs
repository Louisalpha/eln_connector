import { once } from 'node:events';
import { createServer } from 'node:http';
import { gunzipSync } from 'node:zlib';

export const expId = '2947';
export const fieldNames = ['Name', 'Batch No.', 'Specifications', 'Item / model', 'Manufacturer.', 'Remarks'];
export const imagePath = '/synthetic/figures/diagram-41.png';
export const components = [
  { id: 13, relay: 839, type: 'define_data', title: 'Materials and Instruments' },
  { id: 2, relay: 416, type: 'editor_data', title: 'Experimental Procedure' },
  { id: 3, relay: 952, type: 'editor_data', title: 'Results and Discussion' },
  { id: 7, relay: 274, type: 'upload_file_data', title: 'Attachments' },
];
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;')
  .replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const reflection = 'fictional-wire-echo-829';
export const dummyValue = 'layout=' + reflection;

function tableContents(rows, alterHeader, trailingUploadHeader, labels) {
  const materialHeaders = fieldNames.map((name, i) => '<th><input name="field" value="'
    + escape(alterHeader && i === 2 ? 'Incorrect mock heading' : labels?.['field'+(i+1)] ?? name) + '"></th>').join('');
  const head = trailingUploadHeader
    ? materialHeaders + '<th data-name="upload_file"><input name="field" value="上传文件"/></th><th data-name="define_add"></th>'
    : '<th><input name="field" value="文件"></th><th>Warehouse</th>' + materialHeaders;
  const fileControl = '<td class="detail_upload_file"><input class="form-control" value="Mock file selector"></td>';
  const warehouseControl = '<td class="wms_batch_box"><input class="form-control" value="Mock warehouse"></td>';
  const body = rows.map(record => {
    const cells = fieldNames.map((_, i) =>
      '<td><input class="form-control" value="' + escape(record['data' + (i + 1)] ?? '') + '"></td>').join('');
    return '<tr class="biologyData">' + (trailingUploadHeader ? cells + fileControl : fileControl + warehouseControl + cells) + '</tr>';
  }).join('');
  return '<table><thead><tr>' + head + '</tr></thead><tbody>' + body + '</tbody></table>';
}

function storedModule(state, relay) {
  return state.draft?.module_data?.find(mod => Number(mod.info?.exp_module_relay_id) === relay);
}

function brokenColumns(module) {
  if (!module) return false;
  try {
    const names = JSON.parse(module.info.config).column_config.map(column => column.name);
    return !names.includes('define_upload') || !names.includes('define_add');
  } catch {
    return true;
  }
}

function moduleMarkup(component, state) {
  const { id, relay, type, title, componentValue = id === 13 && state.bareDefine ? type : 'module_' + id } = component;
  const stored = storedModule(state, relay);
  let inner;
  if (id === 13) {
    const rows = stored?.data?.field_value ?? [];
    inner = tableContents(state.tamper === 'row order' ? [...rows].reverse() : rows,
      state.draft && state.tamper === 'material header', state.trailingUploadHeader,stored?.data?.field_key);
  } else if (id === 7) {
    inner = state.filePresent && !(state.draft && state.tamper === 'attachment')
      ? '<div class="file_up_box" data-id="6581"><input name="file_name" value="Mock drawing.svg"><textarea>Mock caption.</textarea></div>'
      : '';
  } else {
    let html = stored?.data?.html ?? '';
    if (state.tamper === 'image') html = html.replace(/<img\b[^>]*>/i, '');
    if (id === 2 && state.tamper === 'header border') {
      // Drop only the first procedure header cell's top rule. Keep the table and every other cell intact.
      const firstCell = /<tr\b(?=[^>]*\bclass=["']firstRow["'])[^>]*>\s*<td\b[^>]*>/i;
      html = html.replace(firstCell, cell => cell.replace(/border-top:\s*1\.5pt solid #000000/i, 'border-top: none'));
    }
    if (state.tamper === 'font') html = html.replaceAll('Times New Roman', 'Courier');
    if (state.tamper === 'colspan') html = html.replace(/\scolspan="3"/g, '');
    inner = '<script type="text/plain" class="tinymce_textarea">' + html + '</script>';
  }
  return '<div class="modul_line" id="modul_line_' + relay + '"><section modul_part data-type="' + type + '">'
    + '<input class="modul_part_id" data-id="' + relay + '" value="' + componentValue
    + '" component_type="' + (component.componentType ?? (id === 13 ? '2' : '')) + '">'
    + '<input class="title_input" value="' + escape(stored?.info?.name ?? title) + '">' + inner + '</section></div>';
}

// All traffic passes through Request.formData(), including on hosts where listening is prohibited.
export async function transport(t, handler) {
  let origin;
  const server = createServer(async (incoming, outgoing) => {
    try {
      const data = [];
      for await (const chunk of incoming) data.push(chunk);
      const request = new Request(new URL(incoming.url, origin), {
        method: incoming.method, headers: incoming.headers, body: data.length ? Buffer.concat(data) : undefined,
      });
      const response = await handler(request);
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      outgoing.writeHead(500);
      outgoing.end('invalid synthetic request');
    }
  });
  try {
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
  } catch (error) {
    if (!['EPERM', 'EACCES'].includes(error.code)) throw error;
    t.diagnostic('Loopback listen denied. The same handler receives in-memory HTTP requests.');
    return { baseUrl: 'http://127.0.0.1:18342', fetchImpl: (url, init) => handler(new Request(url, init)) };
  }
  origin = 'http://127.0.0.1:' + server.address().port;
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { baseUrl: origin, fetchImpl: globalThis.fetch };
}

function recordControls(draft) {
  return '<input id="book_id" value="413"><input id="exp_page" value="2&#x39;">'
    + '<input id="template_id" value="18"><input class="last_tab_open_time" value="1712345671">'
    + '<input id="new-input-weather" value="Cloudy"><input id="new-input-temperature" value="19">'
    + '<input id="new-input-humidity" value="47">'
    + '<input name="title" value="' + escape(draft?.base_data?.title ?? 'Synthetic untitled') + '">'
    + '<input name="keywords" value="' + escape(draft?.base_data?.keywords ?? '') + '">';
}

export function makeMock({
  existing = false, tamper, failRoute, failOnCall = 1, reflectRoute, filePresent = existing, bareDefine = false,
  viewedId = expId, editable = 1, trailingUploadHeader = false, initialDraft = null,
} = {}) {
  const state = { modules: existing ? [...components] : [], calls: [], draft: structuredClone(initialDraft),
    tamper, filePresent, bareDefine, trailingUploadHeader };
  const materials = () => state.modules.find(module => module.type === 'define_data');
  const renderingError = () => new Response('错误 (#8)', { status: 500 });
  async function handle(req) {
    const url = new URL(req.url);
    const route = url.searchParams.get('r');
    const form = req.method === 'POST' ? await req.formData() : null;
    state.calls.push({ route, method: req.method, url, fields: form, headers: req.headers });
    if (route === failRoute && state.calls.filter(call => call.route === route).length === failOnCall) {
      return new Response('Synthetic error ' + dummyValue, { status: 500 });
    }
    if (route === reflectRoute) return Response.json({ status: 1, data: { echo: dummyValue } });
    switch (route) {
      case 'experiment/view-exp':
        if (brokenColumns(storedModule(state, materials()?.relay))) return renderingError();
        return Response.json({ status: 1, data: {
          expId: viewedId, edit: editable, tabName: 'Mock binder',
          contentHtml: recordControls(state.draft) + state.modules.map(mod => moduleMarkup(mod, state)).join('\n'),
        } });
      case 'experiment/add-module': {
        const id=Number(form.get('componentId'));
        if (id===11 || id===12) {
          const type=id===11?'lite_data':'abstract_data';
          state.modules.push({id,type,title:form.get('name'),relay:1200+state.modules.length});
          return Response.json({status:1});
        }
        const mod = components.find(entry => entry.id === Number(form.get('componentId')));
        if (!mod || state.modules.some(entry => entry.id === mod.id)) return Response.json({ status: 0 });
        state.modules.push({ ...mod, title: form.get('name') });
        // The second view is authoritative. The mutation acknowledgement deliberately has no usable ID.
        return Response.json({ status: 1 });
      }
      case 'experiment/reload-module': {
        const mod = state.modules.find(entry => String(entry.relay) === url.searchParams.get('relay_id'));
        if (mod?.type === 'define_data' && brokenColumns(storedModule(state, mod.relay))) return renderingError();
        return mod ? Response.json({ status: 1, data: moduleMarkup(mod, state) }) : Response.json({ status: 0 });
      }
      case 'upload/ue-editor-img-upload':
        return Response.json({ state: 'SUCCESS', url: imagePath, original: 'mock.png', title: 'layout.png' });
      case 'experiment/save-module': {
        const info = Object.fromEntries([...form].flatMap(([key, value]) => {
          const name = /^module_data\[info\]\[([a-z_]+)\]$/.exec(key)?.[1];
          return name ? [[name, value]] : [];
        }));
        const target = materials();
        if (editable !== 1 || !target || form.get('exp_id') !== expId || info.component_id !== '13' ||
            info.component_type !== '2' || info.class !== '1' || info.real_id !== String(target.relay) ||
            info.exp_module_relay_id !== info.real_id || info.encode_type !== 'gzip') return Response.json({ status: 0 });
        const data = JSON.parse(gunzipSync(Buffer.from(form.get('module_data[data]'), 'base64')).toString('utf8'));
        const repaired = { info, data };
        if (brokenColumns(repaired)) return Response.json({ status: 0 });
        state.draft ??= { base_data: {}, module_data: [] };
        const index = state.draft.module_data.findIndex(module => Number(module.info?.exp_module_relay_id) === target.relay);
        if (index === -1) state.draft.module_data.push(repaired);
        else state.draft.module_data[index] = repaired;
        return Response.json({ status: 1 });
      }
      case 'experiment/save-experiment':
        state.draft = JSON.parse(gunzipSync(Buffer.from(form.get('tempData'), 'base64')).toString('utf8'));
        if (state.modules.some(m=>m.id===11 || m.id===12)) {
          const order = new Map(state.draft.module_data.map(m=>[m.info.exp_module_relay_id,m.info.class]));
          state.modules.sort((a,b)=>order.get(a.relay)-order.get(b.relay));
        }
        return Response.json({ status: 1, data: {
          exp_id: expId, exp_version: 5, relay_ids: state.modules.map(mod => mod.relay),
        } });
      default:
        return new Response('Outside the synthetic route table.', { status: 404 });
    }
  }
  return { state, handle };
}

export async function startMock(t, options) {
  const { state, handle } = makeMock(options);
  return { state, ...await transport(t, handle) };
}

// One in-memory attachment relay per synthetic page. The caller owns page
// creation and the original handle still processes all editor and save routes.
export function makeAttachmentEcho({files,handle}) {
  if(!(files instanceof Map) || typeof handle!=='function')throw TypeError('Expected a synthetic file map and page handler.');
  const expected=new Map();
  for(const [name,bytes] of files) {
    if(typeof name!=='string' || !name || /[\0-\x1f\\/]/.test(name) ||
       !Buffer.isBuffer(bytes) || bytes.length>=4*1024*1024)throw TypeError('Expected a small synthetic attachment.');
    expected.set(name,Buffer.from(bytes));
  }
  const allocated=new Map(),complete=new Map(),uploaded=[];
  const reject=()=>Response.json({status:0});
  async function attachment(request,route) {
    if(request.method!=='POST')return reject();
    const form=await request.formData();
    if(route==='upload/create-log') {
      const fields=[...form];
      if(fields.length!==1)return reject();
      const [[flag,value]]=fields;
      const log=JSON.parse(value),bytes=expected.get(log?.name);
      if(!bytes || allocated.has(log.name) || !/^[a-f0-9]{32}$/.test(flag) || log.fileFlag!==flag ||
         log.parent_id!=='274' || log.fileSize!==String(bytes.length) || log.chunks!=='1')return reject();
      const id=String(9001+allocated.size);
      allocated.set(log.name,{id,flag});
      return Response.json({status:1,data:{[flag]:{status:1,fileInfo:{id,file_name:log.name},notUploaded:[0]}}});
    }
    const name=form.get('name'),part=form.get('file'),ticket=allocated.get(name);
    if(!ticket || form.get('fileId')!==ticket.id || form.get('fileFlag')!==ticket.flag ||
       part?.name!==name || part.size!==expected.get(name).length || form.get('size')!==String(part.size) ||
       [...form.values()].filter(value=>typeof value!=='string').length!==1 ||
       !Buffer.from(await part.arrayBuffer()).equals(expected.get(name)) || complete.has(name))return reject();
    complete.set(name,ticket.id);
    uploaded.push(name);
    return Response.json({status:1});
  }
  async function echo(request) {
    const route=new URL(request.url).searchParams.get('r');
    if(route==='upload/create-log'||route==='upload/upload-file') {
      try{return await attachment(request,route);}catch{return reject();}
    }
    const reply=await handle(request);
    if(route!=='experiment/view-exp'||!complete.size||!reply.ok)return reply;
    const json=await reply.json();
    if(typeof json.data?.contentHtml==='string') {
      const filesHtml=[...complete].map(([name,id])=>'<div class="file_up_box" data-id="'+id+
        '"><input name="file_name" value="'+escape(name)+'"></div>').join('');
      const relay=/<section modul_part data-type="upload_file_data"><input class="modul_part_id" data-id="274"[^>]*><input class="title_input"[^>]*>/;
      json.data.contentHtml=json.data.contentHtml.replace(relay,element=>element+filesHtml);
    }
    return Response.json(json);
  }
  return {handle:echo,uploaded};
}

// A complete in-memory route set for an import -> model -> save -> retry
// integration test. No provider URL or login data is needed by this fixture.
export function makeBackupMock(original,filename='paper-bridge.docx') {
  const mock=makeMock({existing:true});
  const uploaded=[];
  let image;
  const fetchImpl=async(url,init)=>{
    const u=new URL(url),route=u.searchParams.get('r');
    if(u.pathname===imagePath)return new Response(image,{headers:{'Content-Type':'image/png'}});
    const request=new Request(url,init);
    if(route==='upload/ue-editor-img-upload') {
      const form=await request.clone().formData();
      const pic=[...form.values()].find(v=>typeof v!=='string');
      if(pic)image=Buffer.from(await pic.arrayBuffer());
    }
    if(route==='upload/create-log'){
      const data=await request.formData();
      const [key]=data.keys();
      const entry=JSON.parse(data.get(key));
      if(entry.name!==filename || entry.parent_id!=='274')return Response.json({status:0});
      return Response.json({status:1,data:{[key]:{status:1,fileInfo:{id:9001+uploaded.length,file_name:filename},notUploaded:[0]}}});
    }
    if(route==='upload/upload-file'){
      const data=await request.formData();
      if(data.get('name')!==filename || !Buffer.from(await data.get('file').arrayBuffer()).equals(original))return Response.json({status:0});
      uploaded.push(data.get('fileId'));
      return Response.json({status:1});
    }
    const reply=await mock.handle(request);
    if(route!=='experiment/view-exp'||!uploaded.length)return reply;
    const json=await reply.json();
    const html=uploaded.map(id=>'<div class="file_up_box" data-id="'+id+'"><input name="file_name" value="'+escape(filename)+'"></div>').join('');
    json.data.contentHtml=json.data.contentHtml.replace(/(<input class="title_input" value="上传文件">)/,(_,el)=>el+html);
    return Response.json(json);
  };
  return {...mock,uploaded,fetchImpl};
}
