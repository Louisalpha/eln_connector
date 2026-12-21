// Offline format acceptance. No model, browser, target, account or user library.
// Node 24: node --disable-warning=ExperimentalWarning scripts/verify-library-documents.mjs [--case folder]
import {closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readSync, readdirSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {Socket} from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {attr, children, openPackage, parseXml} from '../src/docx-package.mjs';
import {digest, openLibrary} from '../src/library-store.mjs';
import {bundleToBlocks} from '../src/record-blocks.mjs';
import {isInventoryTable, materialColumnIndices} from '../src/table-renderer.mjs';
import {allBlocks, sectionHeading} from '../src/record-sections.mjs';
import {prepareWorkBuddy} from './prepare-workbuddy.mjs';

const MiB=1024*1024;
let index=0, category='arguments', blocked=0;
function check(value,kind) {
  if(value)return;
  if(kind)category+='-'+kind;
  const error=new Error();
  Error.captureStackTrace(error,check);
  throw error;
}
function forbidden() {blocked++;throw Error();}
function directory(value,allowAlias=false) {
  check(value && !/^[\\/]{2}/.test(value));
  const dir=path.resolve(value);
  if(process.platform==='win32')check(/^[a-z]:\\/i.test(dir));
  // Check ancestors from the drive down before resolving the leaf. A junction
  // under an ordinary-looking local path must not redirect the verifier.
  let current=path.parse(dir).root;
  check(current!==dir);
  for(const name of dir.slice(current.length).split(path.sep)) {
    current=path.join(current,name);
    check(lstatSync(current).isDirectory());
  }
  const canonical=realpathSync.native(dir);
  check(allowAlias || !path.relative(canonical,dir));
  return canonical;
}
function read(file) {
  directory(path.dirname(file));
  const stat=()=>lstatSync(file,{bigint:true});
  const key=s=>[s.dev,s.ino,s.size,s.nlink,s.mtimeNs,s.ctimeNs].join(':');
  const before=stat();
  check(before.isFile() && before.nlink===1n && before.size>0n && before.size<=64n*1024n*1024n);
  check(!path.relative(realpathSync.native(file),file));
  const fd=openSync(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try {
    const stable=()=>key(before)===key(fstatSync(fd,{bigint:true}));
    check(stable());
    const bytes=Buffer.alloc(Number(before.size));
    for(let at=0;at<bytes.length;) {
      const n=readSync(fd,bytes,at,bytes.length-at);
      check(n>0);
      at+=n;
    }
    check(stable() && key(before)===key(stat()));
    return bytes;
  } finally {closeSync(fd);}
}

// Account for active Word content only. There are no external image requests
// and no header/footer decorations or deleted revisions in the reference set.
function sourceShape(bytes) {
  const part=openPackage(bytes);
  const body=children(parseXml(part('word/document.xml')),'body')[0];
  check(body);
  const rels=children(parseXml(part('word/_rels/document.xml.rels')),'Relationship');
  const media=new Map(), images=[], tables=[];
  let inMaterials=false;
  function visit(node,cell) {
    for(const item of children(node)) {
      if(['del','moveFrom','sectPr'].includes(item.name))continue;
      if(item.name==='AlternateContent') {
        visit(children(item,'Choice')[0]??children(item,'Fallback')[0],cell);
        continue;
      }
      if(item.name==='tbl') {
        check(!cell,'nested-table'); // Nested tables do not have a flat, unambiguous projection.
        const rows=children(item,'tr').map(row=>children(row,'tc').map(col=>{
          const value={text:'',images:[]};
          visit(col,value);
          value.text=value.text.trim();
          return value;
        }));
        check(rows.length && rows.every(row=>row.length),'empty-table');
        tables.push({rows,inMaterials});
        continue;
      }
      if(item.name==='p' && !cell) {
        const para={text:'',images:[]};
        visit(item,para);
        const h=sectionHeading(para.text.trim());
        if(h && !h.inline)inMaterials=h.role==='materials';
        continue;
      }
      if(cell) {
        if(item.name==='t')cell.text+=item.children.filter(s=>typeof s==='string').join('');
        if(item.name==='tab')cell.text+='\t';
        if(['p','br','cr'].includes(item.name))cell.text+='\n';
      }
      if(['blip','imagedata'].includes(item.name)) {
        const id=attr(item,'embed')||attr(item,'id');
        if(!id)continue;
        const rel=rels.find(r=>attr(r,'Id')===id);
        check(rel && /\/image$/i.test(attr(rel,'Type')));
        if(/^external$/i.test(attr(rel,'TargetMode')))continue;
        const target=path.posix.resolve('/word',decodeURIComponent(attr(rel,'Target')));
        check(target.startsWith('/word/media/'));
        if(!media.has(target))media.set(target,digest(part(target.slice(1))));
        images.push(media.get(target));
        cell?.images.push(media.get(target));
      }
      visit(item,cell);
    }
  }
  visit(body);
  return {tables,media:[...media.values()].sort(),images:images.sort()};
}
const signature=value=>digest(JSON.stringify(value));

// Accept a removed metadata row only when its labels identify the actual
// destination fields and every nonblank cell is still there.
const labels={
  title:/^(title|experiment|(?:experiment|record|project) (?:title|name)|标题|实验|实验名称|项目名称)$/i,
  keywords:/^(key\s*words?|关键词|关键字)$/i,
  researcher:/^(researchers?|experimenter|operator|研究者|研究人员|实验人员|实验人)$/i,
  startDate:/^((?:experiment )?start(?:ing)? date|开始日期|起始日期|开始时间)$/i,
  endDate:/^((?:experiment )?end date|completion date|结束日期|完成日期|结束时间)$/i,
};
function field({text}) {
  return Object.keys(labels).find(key=>labels[key].test(text.replace(/[.：:\s]+$/g,'').replace(/\s+/g,' ')));
}
function tableProof(tables,blocks,bundle,media) {
  const body=blocks.filter(b=>b.kind==='table');
  const counts={bodyTables:body.length,metadataTables:0,metadataFields:0,materialTables:0,
    materialRowsMatched:0,repeatedMaterialRows:0,materialRows:bundle.materialsRows.length,mixedTables:0};
  const remaining=body.map(b=>signature([[b.columns,...b.rows].map(row=>row.map(s=>s.trim())),
    (b.cellFigures??[]).map(f=>[f.row,f.column,media.get(f.mediaPath)])]));
  const inventory=new Set(bundle.materialsRows.map(signature)), matched=new Set();
  const text=rows=>rows.map(row=>row.map(cell=>cell.text));
  function match(rows,inMaterials) {
    const width=rows.reduce((n,row)=>Math.max(n,row.length),0);
    // One-cell captions become preceding paragraphs. Empty first headers
    // receive a default label and short data rows retain their original span.
    const caption=rows[0].length===1 && width>1;
    const grid=caption?rows.slice(1):rows;
    const values=text(grid);
    while(values[0].length<width)values[0].push('');
    if(!values[0][0])values[0][0]='Components';
    const figures=grid.flatMap((row,i)=>row.flatMap((cell,j)=>cell.images.map(hash=>[i,j,hash])));
    const pos=remaining.indexOf(signature([values,figures]));
    if(pos!==-1) {
      if(caption && rows[0][0].text)check(blocks.some(b=>b.text===rows[0][0].text),'caption');
      remaining.splice(pos,1);
      return true;
    }
    // Never explain away a missing ordinary table by counting arbitrary
    // material rows. Demand a known, unique mapping for every source column.
    const indices=materialColumnIndices(values[0]);
    if(caption || figures.length || !isInventoryTable(indices,values.slice(1),inMaterials))return false;
    for(const row of values.slice(1)) {
      const projected=Array(6).fill('');
      row.forEach((value,j)=>{projected[indices[j]]=value;});
      const key=signature(projected);
      check(inventory.has(key),'material-row');
      if(matched.has(key))counts.repeatedMaterialRows++;
      matched.add(key);
      counts.materialRowsMatched++;
    }
    counts.materialTables++;
    return true;
  }
  for(const {rows,inMaterials} of tables) {
    if(match(rows,inMaterials))continue;
    let fields=0,buffer=[],split=false;
    const flush=()=>{
      if(buffer.length) {
        check(match(buffer,inMaterials),'mixed');
        buffer=[];split=true;
      }
    };
    for(let i=0;i<rows.length;i++) {
      const row=rows[i], keys=row.map(field);
      let pairs;
      if(keys.length>=2 && keys.every(Boolean) && rows[i+1] && rows[i+1].length<=keys.length) {
        const values=rows[++i];
        pairs=keys.map((key,j)=>[key,values[j]?.text]);
      } else if(keys.some(Boolean) && keys.every((key,j)=>j%2 || key)) {
        pairs=keys.flatMap((key,j)=>j%2?[]:[[key,row[j+1]?.text]]);
      } else {buffer.push(row);continue;}
      flush();
      for(const [key,value] of pairs)check(Object.hasOwn(bundle.metadata,key) && (!value || bundle.metadata[key]===value),'metadata');
      fields+=pairs.length;
    }
    check(fields>0,'unmatched');
    flush();
    counts.metadataFields+=fields;
    if(split)counts.mixedTables++;else counts.metadataTables++;
  }
  check(!remaining.length,'unexpected');
  return counts;
}
function inspect(db,id,v,data) {
  const {state,entry,stage}=db.load(id,v);
  check(!entry.delivery && stage==='preview' && state.source.hash===data.hash && digest(db.bytes(data.hash))===data.hash);
  const {bundle}=state;
  const phase=category;
  category=phase+'-images';
  const media=new Map(bundle.media.map(m=>[m.mediaPath,digest(Buffer.from(m.base64,'base64'))]));
  check(media.size===bundle.media.length && signature([...media.values()].sort())===signature(data.media),'bytes');
  const blocks=allBlocks(bundleToBlocks(bundle));
  const images=blocks.flatMap(b=>b.kind==='figure'?[b]:b.cellFigures??[]).map(f=>media.get(f.mediaPath));
  check(signature(images.sort())===signature(data.images),'references');
  const tables=blocks.filter(b=>b.kind==='table').map(b=>signature([b.columns,b.rows])).sort();
  category=phase+'-tables';
  const proof=tableProof(data.tables,blocks,bundle,media);
  category=phase;
  return {snapshot:signature(state),tables:signature([tables,bundle.materialsRows,bundle.metadata]),proof,blocks:blocks.length};
}

async function verify(files,root) {
  const workspace=path.join(root,'empty');
  mkdirSync(workspace);
  let db=openLibrary(workspace), api, total=0;
  const source=new Map(), rows=[], hashes=[];
  try {
    for(const [i,file] of files.entries()) {
      index=i+1;category='input';
      const bytes=read(file), hash=digest(bytes);
      hashes.push(hash);
      total+=bytes.length;
      check(total<=256*MiB);
      if(!source.has(hash)) {
        category='document-structure';
        source.set(hash,{hash,index,...sourceShape(bytes)});
      }
      writeFileSync(path.join(db.paths.inbox,index+'.docx'),bytes,{flag:'wx',mode:0o600});
    }
    index=0;category='binding';
    const {directory}=prepareWorkBuddy({workspace,output:path.join(root,'plugin')});
    const load=name=>import(pathToFileURL(path.join(directory,'scripts',name)));
    const {boundWorkspace}=await load('binding.mjs');
    check(boundWorkspace()===workspace);
    const {createWorkBuddy}=await load('src/workbuddy-mcp.mjs');
    const connect=()=>createWorkBuddy({workspace:boundWorkspace(),startPage:forbidden,imageReader:forbidden,
      localReader:forbidden,scanOptions:{quietMs:0,minAgeMs:0}});
    api=connect();
    category='collection';
    const {data:first}=await api.call('eln_collect');
    check(!first.pending && !first.failed && first.added===source.size && first.items.length===source.size);
    for(const {id,v} of first.items) {
      category='v1';
      const data=source.get(db.load(id,v).state.source.hash);
      check(v===1 && data && !data.id);
      index=data.index;
      data.id=id;
      const one=data.one=inspect(db,id,1,data);
      category='layout-replay';
      let {data:page}=await api.call('eln_prepare',{id,v}), batches=0;
      // Send IDs only. This arbitrary destination exercises the serialization
      // round trip. It is not a classification or a check of model accuracy.
      while(!page.done) {
        check(++batches===page.batch && batches<=page.totalBatches);
        page=(await api.call('place_record',{batchId:page.batchId,
          abstract:page.input.blocks.map(b=>b.id),procedure:[],results:[]})).data;
      }
      check(page.id===id && page.v===2 && page.stage==='preview');
      category='v2';
      const two=data.two=inspect(db,id,2,data);
      check(one.tables===two.tables,'projection');
      rows.push({index,wordTables:data.tables.length,...one.proof,images:data.images.length,
        media:data.media.length,blocks:[one.blocks,two.blocks],batches});
    }
    index=0;category='restart';
    await api.close();api=null;db.close();db=null;
    db=openLibrary(workspace);api=connect();
    const {data:again}=await api.call('eln_collect');
    check(!again.added && !again.pending && !again.failed && !again.items.length && again.skipped===files.length);
    check(db.stats().total===source.size && (await api.call('eln_queue')).data.pending===source.size);
    for(const data of source.values()) {
      index=data.index;
      check(db.record(data.id).head===2 && inspect(db,data.id,1,data).snapshot===data.one.snapshot &&
        inspect(db,data.id,2,data).snapshot===data.two.snapshot);
    }
    category='originals';
    for(const [i,file] of files.entries()) {
      index=i+1;
      check(digest(read(file))===hashes[i] && digest(read(path.join(db.paths.inbox,index+'.docx')))===hashes[i]);
    }
    check(!blocked);
    return {files:files.length,verified:rows.length,repeatAdded:again.added,versions:2,rows:rows.sort((a,b)=>a.index-b.index)};
  } finally {
    try {await api?.close();} finally {db?.close();}
  }
}

async function main(args) {
  check(!args.length || (args.length===2 && args[0]==='--case'));
  const dir=directory(args.length?args[1]:path.join(import.meta.dirname,'..','examples'));
  const names=args.length?readdirSync(dir).filter(n=>/^[^.~].*\.docx$/i.test(n)).sort():['synthetic-record.docx'];
  check(names.length>=1 && names.length<=20);
  const temp=directory(tmpdir(),true); // Windows TEMP may use a short 8.3 alias.
  const root=mkdtempSync(path.join(temp,'ineln-documents-'));
  try {return await verify(names.map(n=>path.join(dir,n)),root);}
  finally {
    check(directory(root)===root && path.dirname(root)===temp && /^ineln-documents-[a-z0-9]+$/i.test(path.basename(root)));
    rmSync(root,{recursive:true,maxRetries:3});
  }
}
const fetch=globalThis.fetch, connect=Socket.prototype.connect;
globalThis.fetch=Socket.prototype.connect=forbidden;
try {console.log(JSON.stringify(await main(process.argv.slice(2))));}
catch(error) {
  // With private input, even a failed assertion may contain source material.
  const at=error.stack?.match(/verify-library-documents\.mjs:(\d+:\d+)/)?.[1];
  console.error(JSON.stringify({index,category:blocked?'blocked':category,at}));
  process.exitCode=1;
} finally {globalThis.fetch=fetch;Socket.prototype.connect=connect;}
