import {readFile, writeFile, mkdir, mkdtemp, readdir, rm, stat, rename} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import os from 'node:os';
import {createServer} from 'node:http';
import {build} from 'esbuild';
import puppeteer from 'puppeteer-core';
import {guardPage,listenDrawServer} from './draw-network.mjs';
import {prepareImages} from './draw-images.mjs';
import {runTool,probeMedia,spawnMediaTool} from './media.mjs';
import {drawFrameContext,drawKeyframeValues} from './draw-time.mjs';
import {sequenceEncodeThreads} from './sequence-encode.mjs';
import {sequenceFileHash} from './sequence.mjs';
const runtimeVersion='vac-unified-1';
const require=createRequire(import.meta.url), directory=dirname(fileURLToPath(import.meta.url));
const hash=value=>createHash('sha256').update(value).digest('hex');
const script=value=>value.replace(/<\/script/gi,'<\\/script');
function sourceBindings(document,source) {
  const bound=new Map((source.image_bindings??[]).map(im=>[im.id,im]));
  for(const n of document.nodes.filter(n=>n.kind==='image')) {
    const first=n.keyframes?.[0],last=n.keyframes?.at(-1);
    bound.set(n.id,{...bound.get(n.id),id:n.id,resource_id:n.resource_id,resource_sha256:n.resource_sha256??'0'.repeat(64),x:n.transform?.x??0,y:n.transform?.y??0,width:n.transform?.width||document.canvas.width,height:n.transform?.height||document.canvas.height,dx:first&&last?last.x-first.x:0,dy:first&&last?last.y-first.y:0,from_frame:first?.frame??0,to_frame:last?.frame??0,fit:n.fit??'contain',opacity:n.opacity??1,mode:n.hidden?'source':'layer'});
  }
  return [...bound.values()];
}
export async function validateUnified(document) {
  if(document?.schema_version!==1 || !Array.isArray(document.nodes) || !Array.isArray(document.sources) || document.nodes.length>128 || document.sources.length>32)throw Error('Invalid DrawDocument');
  const {validateDraw,checkDraw}=await import('./draw-runtime.mjs');
  const spec={...document.canvas,source:' ',engine:'remotion',duration_frames:document.duration_frames};validateDraw(spec);
  const ids=new Set();
  for(const source of document.sources){
    if(!source.id || ids.has(source.id))throw Error('Duplicate or missing source ID');ids.add(source.id);
    await checkDraw({composition:{...spec,...source,...source.canvas,duration_frames:source.duration_frames??document.duration_frames,images:sourceBindings(document,source)},deterministic:true});
  }
  const nodes=new Map();
  for(const node of document.nodes){
    if(!node.id || nodes.has(node.id) || !['source','image','text','group','mask','shape'].includes(node.kind) || !Number.isInteger(node.from) || node.from<0 || !Number.isInteger(node.duration) || node.duration<1)throw Error('Invalid drawing layer');
    if(node.kind==='source'&&!ids.has(node.source_id))throw Error('Missing drawing source');
    if(node.speed && (![node.speed.num,node.speed.den].every(n=>Number.isInteger(n)&&n>0)))throw Error('Invalid layer speed');
    if(node.opacity!==undefined && (!Number.isFinite(node.opacity)||node.opacity<0||node.opacity>1))throw Error('Invalid opacity');
    for(const number of Object.values(node.transform??{}))if(!Number.isFinite(number))throw Error('Invalid transform');
    nodes.set(node.id,node);
  }
  for(const node of nodes.values()){
    const seen=new Set([node.id]);let parent=node.parent_id;
    while(parent){if(seen.has(parent))throw Error('Drawing graph contains a cycle');seen.add(parent);const target=nodes.get(parent);if(!target||!['group','mask'].includes(target.kind))throw Error('Missing layer group');parent=target.parent_id;}
  }
  return spec;
}
function htmlSource(source,gsap,runtime,bindings,images,globals,origin) {
  const byID=Object.fromEntries((bindings??[]).map(im=>[im.id,{...im,src:images[im.resource_id]}]));
  source=source.replace(/(\b(?:src|href|poster)\s*=\s*["'])vac-image:([^"']+)(["'])/gi,(_,start,id,end)=>{
    const image=byID[decodeURIComponent(id)];if(!image?.src)throw Error('Missing bound source image');return start+image.src+end;
  });
  const bootstrap=`<meta http-equiv="Content-Security-Policy" content="connect-src 'none'; img-src data: blob: ${origin??''}; media-src 'none'; font-src data:; frame-src 'none'; object-src 'none'; form-action 'none'"><script>window.__timelines={};window.vacImages=${JSON.stringify(byID).replaceAll('<','\\u003c')};window.vacImages=new Proxy(window.vacImages,{get(t,k,r){if(typeof k!=='string'||k==='then'||k==='toJSON'||k in t)return Reflect.get(t,k,r);window.__vacImageError='Image alias '+String(k)+' is not bound to an imported resource';throw Error(window.__vacImageError)}});window.vac=JSON.parse(${JSON.stringify(JSON.stringify(globals)).replaceAll('<','\\u003c')});window.vac.random=function(key){let h=2166136261;for(const c of String(window.vac.seed)+':'+String(key))h=Math.imul(h^c.charCodeAt(0),16777619);return (h>>>0)/4294967296;};</script><script>${script(gsap)}</script>`;
  const bridge=`<script>${script(runtime)}</script><script>
addEventListener('message',async event=>{
 if(event.source!==parent||event.data?.vac!=='seek')return;
 const {key,frame,fps}=event.data;
 try{
  if(window.__vacImageError)throw Error(window.__vacImageError);
  const started=performance.now();while(!window.__renderReady||!window.__player){if(performance.now()-started>10000)throw Error('HyperFrames runtime not ready');await new Promise(r=>setTimeout(r,10));}
  // The pinned native runtime otherwise snaps to its default 30 fps grid.
  await Promise.resolve(window.__player.renderSeek(frame/fps,{exact:true}));
  if(typeof window.vacFrame==='function')await window.vacFrame({frame,fps,variables:window.vac.variables,theme:window.vac.theme,seed:window.vac.seed});
  await document.fonts.ready;await Promise.all([...document.images].map(i=>i.decode()));
  await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
  parent.postMessage({vac:'frame-ready',key},'*');
 }catch(e){parent.postMessage({vac:'frame-ready',key,error:String(e)},'*');}
});</script>`;
  // Runtime bundles contain replacement tokens such as $&; never interpolate
  // them through String.replace's replacement-string grammar.
  return source.replace(/<head([^>]*)>/i,(_,attributes)=>`<head${attributes}>${bootstrap}`).replace(/<\/body>/i,()=>bridge+'</body>');
}
const pageLimit=value=>Math.max(1,Math.min(8,Math.trunc(Number(value))||1));

export function drawRenderConcurrency(requested,frameCount) {
  if(frameCount<8)return 1;
  const cpus=os.availableParallelism?.()??os.cpus()?.length??2;
  const override=requested??process.env.VAC_DRAW_CONCURRENCY;
  const raw=override==null?'':String(override).trim();
  const target=raw!==''&&Number.isFinite(Number(raw))?pageLimit(raw):
    Math.max(1,Math.min(4,Math.floor(cpus/2)||2));
  return Math.min(target,Math.max(1,Math.floor(frameCount/4)));
}

async function settleAll(tasks) {
  const results=await Promise.allSettled(tasks);
  const failure=results.find(r=>r.status==='rejected');
  if(failure)throw failure.reason;
}

// Only the static browser runtime is shared across hosts, never project code.
let sceneBundlePromise;
function loadSceneBundle() {
  return sceneBundlePromise??=build({
    entryPoints:[join(directory,'unified-scene.jsx')],bundle:true,write:false,format:'iife',
    platform:'browser',jsx:'automatic',loader:{'.glsl':'text','.svg':'text'},define:{'process.env.NODE_ENV':'"production"'}
  }).then(bundle=>Buffer.from(bundle.outputFiles[0].contents)).catch(error=>{
    sceneBundlePromise=undefined;
    throw error;
  });
}

/** Owned, persistent frame adapter. Caller must close; it never downloads a browser. */
export async function openUnifiedDraw({document,assets=[],output_dir,browser_path,browser:sharedBrowser,pages=1,signal,on_state=()=>{}}) {
  signal?.throwIfAborted();
  on_state('compiling');
  await validateUnified(document);
  const root=resolve(output_dir);await mkdir(root,{recursive:true});
  on_state('loading');
  const images={},imageFiles=new Map(),imageBuffers=new Map();
  function loadImage(url) {
    if(!imageBuffers.has(url))imageBuffers.set(url,readFile(imageFiles.get(url)).catch(error=>{
      imageBuffers.delete(url);
      throw error;
    }));
    return imageBuffers.get(url);
  }
  const digest=async path=>hash(await readFile(path));
  for(const node of document.nodes.filter(n=>n.kind==='image')){
    const asset=assets.find(a=>a.resource_id===node.resource_id);
    if(!asset || node.resource_sha256 && node.resource_sha256!==(asset.binding_sha256??asset.sha256))throw Error('Image binding changed: '+node.resource_id);
  }
  // Full-resolution RAW images can exceed the DevTools message limit when
  // duplicated as data URIs in HTML plus React inputs. Serve only prepared,
  // hash-checked owned files and send short URLs through the frame protocol.
  for(const asset of await prepareImages(assets,root,digest)){const url='/images/'+hash(asset.resource_id+':'+asset.prepared_sha256)+'.png';images[asset.resource_id]=url;imageFiles.set(url,asset.path);}
  for(const node of document.nodes)if(node.kind==='image'&&!images[node.resource_id])throw Error('Missing project image '+node.resource_id);
  let gsap='',runtime='';
  const tabs=[];
  let currentDocument,displayDocument,html={},htmlHash='',browser,server,origin='',closing;
  function setDocument(d) {
    currentDocument=structuredClone(d);
    displayDocument={...currentDocument,sources:currentDocument.sources.map(({source,...s})=>s),asset_bindings:undefined};
    for(const tab of tabs)tab.documentDirty=true;
  }
  setDocument(document);
  const reactSources=new Map(),motionSources=new Map(),compileCounts=new Map();
  const lifecycle=[];const trace=(type,message='')=>{lifecycle.push({type,message:String(message),at:Date.now()});if(lifecycle.length>12)lifecycle.shift();};
  const eachPage=action=>settleAll(tabs.map(({page})=>action(page)));
  const installMotion=async(page,id,{code,spec})=>{
    await page.addScriptTag({content:code});
    await page.evaluate(({id,spec})=>window.vacInstallMotion(id,window.VacMotionBuild.default,spec),{id,spec});
  };
  const install=async(page,id,code)=>{await page.addScriptTag({content:code});await page.evaluate(id=>window.vacInstallSource(id),id);};
  async function compile(d){
    const needed=new Set(d.nodes.filter(n=>n.kind==='source').map(n=>n.source_id));
    const htmlSources=d.sources.filter(s=>s.engine==='hyperframes'&&needed.has(s.id));
    if(htmlSources.length&&!runtime){gsap=await readFile(require.resolve('gsap/dist/gsap.min.js'),'utf8');runtime=await readFile(join(dirname(require.resolve('hyperframes/package.json')),'dist/hyperframe.runtime.iife.js'),'utf8');}
    html=Object.fromEntries(htmlSources.map(s=>[s.id,htmlSource(s.source,gsap,runtime,sourceBindings(d,s),images,{variables:d.variables??{},theme:d.theme??{},seed:d.seed??0},origin)]));
    const generated=hash(JSON.stringify(html));if(generated!==htmlHash){htmlHash=generated;for(const tab of tabs)tab.resourcesDirty=true;}
    const motion=d.sources.filter(s=>s.engine==='motion_canvas');
    for(const id of motionSources.keys())if(!motion.some(s=>s.id===id)){motionSources.delete(id);await eachPage(page=>page.evaluate(id=>window.vacRemoveMotion(id),id));}
    for(const source of motion){
      const spec={...d.canvas,...source.canvas,seed:d.seed??0,variables:d.variables??{}},signature=hash(JSON.stringify([source.source,spec]));
      if(motionSources.get(source.id)?.signature===signature)continue;
      const bundle=await build({stdin:{contents:source.source,loader:'tsx',resolveDir:join(directory,'..')},bundle:true,write:false,format:'iife',globalName:'VacMotionBuild',platform:'browser',jsx:'automatic',jsxImportSource:'@motion-canvas/2d/lib',plugins:[{name:'shared-motion-runtime',setup(b){
        b.onResolve({filter:/^@motion-canvas\/(core|2d)(?:\/lib\/jsx-runtime)?$/},args=>({path:args.path,namespace:'motion'}));
        b.onLoad({filter:/.*/,namespace:'motion'},args=>({contents:'module.exports=window.'+({'@motion-canvas/core':'__vacMotionCore','@motion-canvas/2d':'__vacMotion2D','@motion-canvas/2d/lib/jsx-runtime':'__vacMotionJSX'}[args.path]),loader:'js'}));
      }}]});
      motionSources.set(source.id,{signature,code:bundle.outputFiles[0].text,spec});compileCounts.set(source.id,(compileCounts.get(source.id)??0)+1);
      await eachPage(page=>installMotion(page,source.id,motionSources.get(source.id)));
    }
    const react=d.sources.filter(s=>s.engine==='remotion');
    for(const id of reactSources.keys())if(!react.some(s=>s.id===id)){reactSources.delete(id);await eachPage(page=>page.evaluate(id=>window.vacRemoveSource(id),id));}
    for(const source of react){
      const signature=hash(source.source);if(reactSources.get(source.id)?.signature===signature)continue;
      on_state('compiling');
      const bundle=await build({stdin:{contents:source.source,loader:'tsx',resolveDir:join(directory,'..')},bundle:true,write:false,format:'iife',globalName:'VacSourceBuild',platform:'browser',jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'},plugins:[{name:'shared-drawing-runtime',setup(b){
        b.onResolve({filter:/^(react(?:\/jsx-runtime)?|remotion)$/},args=>({path:args.path,namespace:'shared'}));
        b.onLoad({filter:/.*/,namespace:'shared'},args=>({contents:'module.exports=window.'+({'react':'__vacReact','react/jsx-runtime':'__vacJSX',remotion:'__vacRemotion'}[args.path]),loader:'js'}));
      }}]});
      const code=bundle.outputFiles[0].text;reactSources.set(source.id,{signature,code});compileCounts.set(source.id,(compileCounts.get(source.id)??0)+1);await eachPage(page=>install(page,source.id,code));
    }
  }
  async function createTab() {
    signal?.throwIfAborted();
    const page=await browser.newPage();
    // Track ownership before guardPage, which can itself fail during CDP setup.
    const tab={page,serial:Promise.resolve(),resourcesDirty:true,documentDirty:true,lastScale:undefined};
    tabs.push(tab);
    signal?.throwIfAborted();
    await guardPage(page,{origin});
    page.on('close',()=>trace('page-closed'));page.on('error',error=>trace('page-crashed',error.message));
    page.on('pageerror',error=>process.stderr.write('[unified browser] '+error.message+'\n'));
    page.on('console',message=>{if(message.type()==='error')process.stderr.write('[unified console] '+message.text()+'\n');});
    await page.setViewport({width:document.canvas.width,height:document.canvas.height,deviceScaleFactor:1});
    await page.goto(origin,{waitUntil:'load'});await page.waitForFunction('window.vacReady===true');
    for(const [id,source] of reactSources)await install(page,id,source.code);
    for(const [id,source] of motionSources)await installMotion(page,id,source);
    let seekSerial=0;
    tab.seek=request=>{
      if(closing)return Promise.reject(Error('Frame adapter disposed'));
      const result=tab.serial.then(()=>seek(request));
      tab.serial=result.catch(()=>{});
      return result;
    };
    async function seek(request) {
      signal?.throwIfAborted();
      on_state('updating');
      if(!Number.isInteger(request.frame)||request.frame<0||request.frame>=currentDocument.duration_frames)throw Error('Frame outside drawing');
      const key=(request.request_id??'frame')+':'+(++seekSerial);
      const scale=Math.min(1,Math.max(.1,request.scale??1));
      const width=Math.ceil(currentDocument.canvas.width*scale),height=Math.ceil(currentDocument.canvas.height*scale),viewport=page.viewport();
      if(viewport?.width!==width||viewport?.height!==height)await page.setViewport({width,height,deviceScaleFactor:1});
      if(scale!==tab.lastScale) {
        await page.evaluate(scale=>{const root=document.getElementById('root');root.style.transform='scale('+scale+')';root.style.transformOrigin='top left';},scale);
        tab.lastScale=scale;
      }
      const {includeGeometry=true}=request;
      const bounds=await page.evaluate(snapshot=>window.vacSeek(snapshot),{
        frame:request.frame,key,includeGeometry,
        ...(tab.documentDirty?{document:displayDocument}:{}),
        ...(tab.resourcesDirty?{resources:{assets:images,html}}:{})
      });
      tab.resourcesDirty=false;
      tab.documentDirty=false;
      const raw=await page.screenshot({type:'png',omitBackground:true,optimizeForSpeed:true,captureBeyondViewport:false});
      const png=Buffer.isBuffer(raw)?raw:Buffer.from(raw.buffer,raw.byteOffset,raw.byteLength);
      if(includeGeometry===false)return {frame:request.frame,png};
      const geometry=bounds.map(b=>({...b,x:b.x/scale,y:b.y/scale,width:b.width/scale,height:b.height/scale}));
      const times=new Map(),active=n=>drawFrameContext(currentDocument,n.id,request.frame,times).active;
      const used=new Set(currentDocument.nodes.filter(n=>active(n)&&n.kind==='source').map(n=>n.source_id));
      const engines=[...new Set(currentDocument.sources.filter(s=>used.has(s.id)).map(s=>s.engine))].sort();
      return {frame:request.frame,revision:request.revision,request_id:request.request_id,session:request.session,content_version:request.content_version,png,geometry,engines,...(engines.includes('hyperframes')?{hyperframes_protocol:'native-player-renderSeek'}:{})};
    }
  }
  // Interrupt a pending CDP evaluation on cancellation, including stalled source code.
  // Keep ownership of shared preview browsers with their original caller.
  function closeTab(tab) {
    return tab.closing??=Promise.resolve().then(()=>tab.page.close());
  }
  function interrupt() {
    for(const tab of tabs)closeTab(tab).catch(()=>{});
  }
  async function dispose() {
    signal?.removeEventListener('abort',interrupt);
    await Promise.all(tabs.map(tab=>tab.serial));
    trace('dispose');
    try {
      await Promise.allSettled(tabs.map(closeTab));
      if(!sharedBrowser)await browser?.close();
    } finally {
      if(server)await new Promise(done=>{server.close(done);server.closeAllConnections?.();});
      imageBuffers.clear();
    }
  }
  try{
    signal?.throwIfAborted();
    const sceneBundle=await loadSceneBundle();
    server=createServer(async(req,res)=>{
      try{
        if(req.method!=='GET'){res.statusCode=405;res.end();return;}
        if(imageFiles.has(req.url)){
          res.setHeader('Content-Type','image/png');
          res.setHeader('Access-Control-Allow-Origin','*');
          res.setHeader('Cache-Control','public,max-age=31536000,immutable');
          res.end(await loadImage(req.url));
        }else if(req.url==='/scene.js'){
          res.setHeader('Content-Type','application/javascript');res.end(sceneBundle);
        }else if(req.url==='/'){
          res.setHeader('Content-Type','text/html');res.end('<!doctype html><html><head><style>html,body{margin:0;background:transparent;overflow:hidden}</style></head><body><div id="root"></div><script src="/scene.js"></script></body></html>');
        }else{res.statusCode=404;res.end();}
      }catch{res.statusCode=500;res.end();}
    });
    await listenDrawServer(server);
    origin='http://127.0.0.1:'+server.address().port;
    for(const id of Object.keys(images))images[id]=origin+images[id];
    await compile(document);
    signal?.throwIfAborted();
    const {drawBrowser}=await import('./draw-runtime.mjs');
    browser=sharedBrowser??await puppeteer.launch({executablePath:browser_path??drawBrowser('unified'),headless:true,args:['--disable-background-timer-throttling','--disable-renderer-backgrounding','--force-color-profile=srgb']});
    if(!sharedBrowser){
      browser.on('disconnected',()=>trace('disconnected'));
      browser.process()?.on('exit',(code,signal)=>trace('browser-exit',JSON.stringify({code,signal})));
      browser.process()?.stderr?.on('data',chunk=>trace('browser-stderr',String(chunk).slice(-1600)));
    }
    signal?.throwIfAborted();
    signal?.addEventListener('abort',interrupt,{once:true});
    const count=pageLimit(pages);
    if(count===1)await createTab();
    else await settleAll(Array.from({length:count},createTab));
    signal?.throwIfAborted();
  } catch(error) {
    await dispose().catch(()=>{});
    signal?.throwIfAborted();
    throw error;
  }
  return {
    diagnostics:()=>({source_compiles:Object.fromEntries(compileCounts),host_loads:1,pages:tabs.length,asset_transport:'owned-http',resource_manifest_bytes:Buffer.byteLength(JSON.stringify({assets:images,html})),browser_connected:browser.connected,page_closed:tabs.some(t=>t.page.isClosed()),lifecycle}),
    workers:tabs.map(tab=>({seek:tab.seek})),
    seek:tabs[0].seek,
    update(d) {
      if(closing)return Promise.reject(Error('Frame adapter disposed'));
      // Barrier across all queues, including seeks submitted immediately after update.
      const result=Promise.all(tabs.map(t=>t.serial)).then(async()=>{
        await validateUnified(d);
        await compile(d);
        await eachPage(page=>page.setViewport({width:d.canvas.width,height:d.canvas.height,deviceScaleFactor:1}));
        setDocument(d);
      });
      const barrier=result.catch(()=>{});
      for(const tab of tabs)tab.serial=barrier;
      return result;
    },
    close:()=>closing??=dispose()
  };
}

// Only compare within one immutable document. Static node properties belong
// to the disk cache key, while child activation follows the parent's clock.
export function drawFrameVisualSignature(document,frame) {
  const times=new Map();
  return JSON.stringify(document.nodes.map(node=>{
    const time=drawFrameContext(document,node.id,frame,times);
    if(!time.active)return [node.id,false];
    return [node.id,true,node.kind==='source'?time.frame:null,
      node.keyframes?.length?drawKeyframeValues(node,time):null];
  }));
}

async function writeFileAtomic(target,bytes) {
  const temporary=target+'.partial';
  try {
    await writeFile(temporary,bytes);
    await rename(temporary,target);
  } catch(error) {
    await rm(temporary,{force:true}).catch(()=>{});
    throw error;
  }
}

function createBoundedWriter(limit=4) {
  const pending=new Set();
  let failure;
  return {
    async enqueue(write) {
      while(pending.size>=limit)await Promise.race(pending);
      if(failure)throw failure;
      const task=Promise.resolve().then(write).catch(error=>{failure??=error;})
        .finally(()=>pending.delete(task));
      pending.add(task);
    },
    async drain({suppressError=false}={}) {
      await Promise.all(pending);
      if(failure&&!suppressError)throw failure;
    }
  };
}

async function cachedPNG(path,entry) {
  if(!Number.isSafeInteger(entry?.size)||entry.size<=0||!entry.sha256)return;
  try {
    const info=await stat(path);
    if(!info.isFile()||info.size!==entry.size)return;
    const png=await readFile(path);
    if(png.length===entry.size&&hash(png)===entry.sha256)return png;
  } catch(error) {
    if(error.code!=='ENOENT')throw error;
  }
}

function validateRange(document,from,to,step) {
  if(!Number.isSafeInteger(document?.duration_frames)||document.duration_frames<1||
    !Number.isSafeInteger(step)||step<1||!Number.isSafeInteger(from)||from<0||
    from>=document.duration_frames||from%step||!Number.isSafeInteger(to)||to<=from)
    throw Error('Invalid drawing frame range');
}

function drawFrames(document,from,to,step) {
  validateRange(document,from,to,step);
  const end=Math.min(to,document.duration_frames);
  return Array.from({length:Math.ceil((end-from)/step)},(_,i)=>from+i*step);
}

async function seekPNG(worker,frame,composition,scale) {
  const request=composition?{frame,request_id:'export-'+frame,revision:composition.revision,
    content_version:composition.content_version}:{frame,request_id:'source-'+frame,scale};
  return (await worker.seek({...request,includeGeometry:false})).png;
}

export async function streamDrawFrames({document,assets=[],output_dir,from=0,to=document?.duration_frames,
  step=1,scale=1,composition,concurrency,openHost=openUnifiedDraw,writeFrame,signal}) {
  const frameList=drawFrames(document,from,to,step);
  const workerCount=Math.min(drawRenderConcurrency(concurrency,frameList.length),frameList.length);
  const chunkSize=8,maxBuffered=Math.max(16,workerCount*chunkSize);
  const ready=new Map(),waiters=new Set(),hostAbort=new AbortController();
  let nextClaimIdx=0,nextEmitIdx=0,aborted=false,primaryError,host,cancelWrite;
  const wait=()=>new Promise(resolve=>waiters.add(resolve));
  function wake() {
    for(const resolve of waiters)resolve();
    waiters.clear();
  }
  function stop(error) {
    if(aborted)return;
    aborted=true;
    primaryError=error;
    hostAbort.abort(error);
    cancelWrite?.(error);
    wake();
  }
  const onAbort=()=>stop(signal.reason);
  async function produce(worker) {
    while(!aborted&&nextClaimIdx<frameList.length) {
      const start=nextClaimIdx,end=Math.min(start+chunkSize,frameList.length);
      // Reserve the entire chunk, including in-flight seeks and the pending write.
      if(end-nextEmitIdx>maxBuffered){await wait();continue;}
      nextClaimIdx=end;
      let previous,png;
      for(let i=start;i<end&&!aborted;i++) {
        const frame=frameList[i],signature=drawFrameVisualSignature(document,frame);
        if(signature!==previous)png=await seekPNG(worker,frame,composition,scale);
        if(aborted)return;
        previous=signature;
        ready.set(i,png);
        wake();
      }
    }
  }
  async function consume() {
    while(!aborted&&nextEmitIdx<frameList.length) {
      if(!ready.has(nextEmitIdx)){await wait();continue;}
      const png=ready.get(nextEmitIdx);
      ready.delete(nextEmitIdx);
      // A producer failure must also unblock a consumer waiting for pipe capacity.
      try {
        await new Promise((resolve,reject)=>{
          cancelWrite=reject;
          Promise.resolve(writeFrame(png,frameList[nextEmitIdx])).then(resolve,reject);
        });
      } finally {cancelWrite=undefined;}
      nextEmitIdx++;
      wake();
    }
  }
  signal?.throwIfAborted();
  signal?.addEventListener('abort',onAbort,{once:true});
  try {
    host=await openHost({document,assets,output_dir,pages:workerCount,signal:hostAbort.signal});
    const workers=host.workers?.length?host.workers:[host];
    await Promise.allSettled([...workers.map(worker=>produce(worker).catch(stop)),consume().catch(stop)]);
  } catch(error) {stop(error);}
  finally {
    ready.clear();
    try {await host?.close();} catch(error) {stop(error);}
    signal?.removeEventListener('abort',onAbort);
  }
  if(aborted)throw primaryError;
}

const frameName=(frame,step)=>String(frame/step).padStart(6,'0')+'.png';

async function verifyImages(assets) {
  for(const asset of assets) {
    if(await sequenceFileHash(asset.path)!==asset.sha256)throw Error('Image binding changed: '+asset.resource_id);
  }
}

async function writeDrawFrames({document,assets=[],output_dir,from=0,to=document.duration_frames,step=1,
  scale=1,openHost,composition,frames,concurrency,signal}) {
  const missing=[];
  for(const frame of drawFrames(document,from,to,step)) {
    signal?.throwIfAborted();
    const name=frameName(frame,step);
    if(!frames||!await cachedPNG(join(output_dir,name),frames[name]))missing.push(frame);
  }
  if(!missing.length){await verifyImages(assets);return false;}
  signal?.throwIfAborted();
  const pages=drawRenderConcurrency(concurrency,missing.length);
  const sliceAbort=new AbortController();
  const onCallerAbort=()=>sliceAbort.abort(signal.reason);
  signal?.addEventListener('abort',onCallerAbort,{once:true});
  let host,workers,writer,primaryError;
  const fail=error=>{primaryError??=error;if(!sliceAbort.signal.aborted)sliceAbort.abort(error);};
  async function renderSlice(worker,index) {
    const start=Math.floor(index*missing.length/workers.length);
    const end=Math.floor((index+1)*missing.length/workers.length);
    let previous;
    for(let i=start;i<end&&!primaryError;i++) {
      sliceAbort.signal.throwIfAborted();
      const frame=missing[i],name=frameName(frame,step);
      const signature=drawFrameVisualSignature(document,frame);
      if(frames&&frame>from&&missing[i-1]!==frame-step) {
        // A gap in missing means the predecessor was verified. Re-read only on reuse.
        const prior=frameName(frame-step,step);
        previous=undefined;
        if(signature===drawFrameVisualSignature(document,frame-step)) {
          const png=await cachedPNG(join(output_dir,prior),frames[prior]);
          if(png)previous={signature,png,entry:frames[prior]};
        }
      }
      const reuse=previous?.signature===signature;
      const png=reuse?previous.png:await seekPNG(worker,frame,composition,scale);
      sliceAbort.signal.throwIfAborted();
      await writer.enqueue(()=>writeFileAtomic(join(output_dir,name),png));
      const entry=frames&&(reuse?previous.entry:{size:png.length,sha256:hash(png)});
      if(frames)frames[name]=entry;
      previous={png,signature,entry};
    }
  }
  try {
    host=await openHost({document,assets,output_dir,pages,signal:sliceAbort.signal});
    workers=host.workers?.length?host.workers:[host];
    writer=createBoundedWriter(Math.max(4,workers.length*2));
    await Promise.allSettled(workers.map((worker,i)=>renderSlice(worker,i).catch(fail)));
    await writer.drain({suppressError:Boolean(primaryError)});
    if(primaryError)throw primaryError;
    signal?.throwIfAborted();
    return true;
  } finally {
    signal?.removeEventListener('abort',onCallerAbort);
    if(host){
      try{await host.close();}
      catch(closeErr){if(!primaryError)throw closeErr;}
    }
  }
}

const PIPE_CLOSED_CODE='VAC_PIPE_CLOSED';
const EARLY_SUCCESS=Symbol('vac-early-success');

function pipeClosedError() {
  return Object.assign(Error('FFmpeg input closed early'),{code:PIPE_CLOSED_CODE});
}

function isPipeError(error) {
  return Boolean(error&&['EPIPE','ECONNRESET','EOF','ERR_STREAM_DESTROYED','ERR_STREAM_WRITE_AFTER_END',PIPE_CLOSED_CODE].includes(error.code));
}

function writePipeChunk(stdin,png,signal) {
  signal?.throwIfAborted();
  if(stdin.destroyed||!stdin.writable)throw pipeClosedError();
  if(stdin.write(png))return;
  return new Promise((resolve,reject)=>{
    const finish=error=>{
      stdin.off('drain',drained);
      stdin.off('close',closed);
      stdin.off('error',finish);
      signal?.removeEventListener('abort',aborted);
      if(error)reject(error);else resolve();
    };
    const drained=()=>finish();
    const closed=()=>finish(pipeClosedError());
    const aborted=()=>finish(signal.reason??Error('Pipe write aborted'));
    stdin.once('drain',drained);
    stdin.once('close',closed);
    stdin.once('error',finish);
    signal?.addEventListener('abort',aborted,{once:true});
    if(signal?.aborted)aborted();
    else if(stdin.destroyed||!stdin.writable)closed();
  });
}

// Both export paths own exactly one pipe. Reap the child before removing its output.
export async function encodeDrawStream(args,{timeoutMs,signal,allowEarlyExit=false,...spec}) {
  const step=spec.step??1;
  const requestedTo=spec.to??spec.document?.duration_frames;
  validateRange(spec.document,spec.from??0,requestedTo,step);
  const end=Math.min(requestedTo,spec.document.duration_frames);
  const streamAbort=new AbortController();
  const abort=()=>streamAbort.abort(signal.reason);
  const ff=spawnMediaTool('ffmpeg',args,{timeoutMs,signal,pipeStdin:true});
  signal?.addEventListener('abort',abort,{once:true});
  let lastFrameStarted=false,ffDone=false,ffFailed=false;
  ff.done.then(()=>{
    ffDone=true;
    if(!lastFrameStarted) {
      streamAbort.abort(allowEarlyExit?EARLY_SUCCESS:Error('FFmpeg exited before receiving all frames'));
    }
  },error=>{
    ffDone=true;
    ffFailed=true;
    streamAbort.abort(error);
  });
  try {
    await streamDrawFrames({...spec,to:end,step,signal:streamAbort.signal,async writeFrame(png,frame) {
      const isLast=frame+step>=end;
      if(isLast)lastFrameStarted=true;
      try {
        await writePipeChunk(ff.stdin,png,streamAbort.signal);
      } catch(error) {
        if(isLast&&ffDone&&!ffFailed)return;
        throw error;
      }
      // Signal EOF before waiting for Chromium teardown. FFmpeg can finish meanwhile.
      if(isLast)ff.stdin.end();
    }});
    await ff.done;
  } catch(error) {
    if(error===EARLY_SUCCESS) {
      ff.stdin.destroy();
      await ff.done;
      return;
    }
    if(isPipeError(error)) {
      ff.stdin.destroy();
      // Give FFmpeg a short grace window to exit and surface its authoritative exit code / stderr.
      const grace=setTimeout(()=>ff.abort(error),1000);
      grace.unref();
      try {
        await ff.done;
        clearTimeout(grace);
        if(allowEarlyExit||lastFrameStarted)return;
        throw Error('FFmpeg exited before receiving all frames');
      } catch(ffError) {
        clearTimeout(grace);
        throw ffError;
      }
    }
    ff.abort(error);
    await ff.done.catch(()=>{});
    throw error;
  } finally {signal?.removeEventListener('abort',abort);}
}

async function outputFrameCount(media,path,run,signal) {
  const frames=media.video?.frames;
  if(Number.isSafeInteger(frames)&&frames>0)return frames;
  for(const type of ['packets','frames']) {
    const field='nb_read_'+type;
    try {
      const result=JSON.parse(await run('ffprobe',['-v','error','-count_'+type,'-select_streams','v:0',
        '-show_entries','stream='+field,'-of','json',path],{timeoutMs:60_000,signal}));
      const count=Number(result.streams?.[0]?.[field]);
      if(Number.isSafeInteger(count)&&count>0)return count;
    } catch(error) {
      if(signal?.aborted||type==='frames'||error.name==='AbortError')throw error;
    }
  }
}

// The encoder sees one final RGBA frame sequence. No per-engine H.264 intermediates.
export async function renderUnifiedDraw(input,{run=runTool,probe=probeMedia,openHost=openUnifiedDraw}={}) {
  input.signal?.throwIfAborted();
  const c=input.composition,d=c.document;await validateUnified(d);
  const output=resolve(input.output_dir);await mkdir(output,{recursive:true});
  const format=input.format??'mp4';
  if(!['mp4','webm-alpha','prores4444'].includes(format))throw Error('Unsupported drawing output format');
  const filename=format==='mp4'?'program.mp4':format==='webm-alpha'?'program.webm':'program.mov';
  const stage=await mkdtemp(join(output,'.unified-')),outputPath=join(stage,filename);
  try{
    const {signal,concurrency}=input;
    const spec={document:d,assets:input.assets,output_dir:stage,composition:c,openHost,signal,concurrency};
    const threads=sequenceEncodeThreads(input.threads);
    const codec=format==='mp4'?['-c:v','libx264','-crf','18','-pix_fmt','yuv420p','-movflags','+faststart']:format==='webm-alpha'?['-c:v','libvpx-vp9','-pix_fmt','yuva420p','-auto-alt-ref','0','-crf','18','-b:v','0']:['-c:v','prores_ks','-profile:v','4','-pix_fmt','yuva444p10le'];
    const rate=['-framerate',`${d.canvas.fps.num}/${d.canvas.fps.den}`];
    const outputArgs=['-frames:v',String(d.duration_frames),...codec,'-threads',String(threads),outputPath];
    const timeoutMs=300000;
    if(run===runTool&&input.stream!==false) {
      await encodeDrawStream(['-v','error','-y',...rate,'-f','image2pipe','-vcodec','png','-i','pipe:0',...outputArgs],{...spec,timeoutMs});
    } else {
      await writeDrawFrames(spec);
      await run('ffmpeg',['-v','error','-nostdin','-y',...rate,'-i',join(stage,'%06d.png'),...outputArgs],{timeoutMs,signal});
    }
    const media=await probe(outputPath,{signal});
    if(media.video?.width!==d.canvas.width||media.video?.height!==d.canvas.height||await outputFrameCount(media,outputPath,run,signal)!==d.duration_frames)throw Error('Unified output frame validation failed');
    const report={environment_version:input.environment_version??'',engine:'unified',runtime_version:runtimeVersion,content_version:c.content_version,sha256:await sequenceFileHash(outputPath),size_bytes:(await stat(outputPath)).size,width:d.canvas.width,height:d.canvas.height,frames:d.duration_frames,duration:d.duration_frames*d.canvas.fps.den/d.canvas.fps.num,format,alpha:format==='mp4'?'opaque':'straight',color_space:'srgb',file:filename};
    signal?.throwIfAborted();
    await rename(outputPath,join(output,filename));await writeFileAtomic(join(output,'program.json'),JSON.stringify(report));
    return report;
  }finally{await rm(stage,{recursive:true,force:true});}
}

/** FrameSource used by sequence composition: editable source -> lossless RGBA
 * frames, with its own rational source clock. Final sequence encoding happens
 * once after footage, audio, subtitles and drawing pixels are composed. */
async function readDrawCache({document,assets=[],output_dir,scale=1,frame_step=1}) {
  const bindings=assets.map(a=>({resource_id:a.resource_id,binding:a.binding_sha256??a.sha256,sha256:a.sha256}))
    .sort((a,b)=>a.resource_id<b.resource_id?-1:a.resource_id>b.resource_id?1:0);
  const spec_hash=hash(JSON.stringify({runtime_version:runtimeVersion,document,assets:bindings,scale,frame_step}));
  const manifest=join(output_dir,'.draw-cache.json');
  let cache;
  try {cache=JSON.parse(await readFile(manifest,'utf8'));}
  catch(error) {if(error.code!=='ENOENT'&&!(error instanceof SyntaxError))throw error;}
  const validCache=cache?.spec_hash===spec_hash&&cache.frames&&typeof cache.frames==='object'&&!Array.isArray(cache.frames);
  return {manifest,spec_hash,frames:validCache?cache.frames:null};
}

export async function hasCompleteDrawFrameCache(options) {
  const {document,assets=[],output_dir,from_frame=0,to_frame=document?.duration_frames,frame_step=1,signal}=options;
  const list=drawFrames(document,from_frame,to_frame,frame_step);
  const {frames}=await readDrawCache(options);
  if(!frames)return false;
  for(const frame of list) {
    signal?.throwIfAborted();
    const name=frameName(frame,frame_step);
    if(!await cachedPNG(join(output_dir,name),frames[name]))return false;
  }
  await verifyImages(assets);
  return true;
}

export async function prepareDrawFrameSource(options,{openHost=openUnifiedDraw}={}) {
  const {document,assets=[],output_dir,from_frame=0,to_frame=document?.duration_frames,
    scale=1,frame_step=1,concurrency,signal}=options;
  signal?.throwIfAborted();
  validateRange(document,from_frame,to_frame,frame_step);
  await mkdir(output_dir,{recursive:true});
  const {manifest,spec_hash,frames:cached}=await readDrawCache(options);
  signal?.throwIfAborted();
  if(!cached) {
    await rm(manifest,{force:true});
    for(const entry of await readdir(output_dir,{withFileTypes:true})) {
      if(entry.isFile()&&/^\d{6}\.png(?:\.partial)?$/.test(entry.name))await rm(join(output_dir,entry.name),{force:true});
    }
  }
  const frames=cached??{};
  const changed=await writeDrawFrames({document,assets,output_dir,openHost,frames,scale,concurrency,signal,
    from:from_frame,to:Math.min(to_frame,document.duration_frames),step:frame_step});
  signal?.throwIfAborted();
  if(changed)await writeFileAtomic(manifest,JSON.stringify({spec_hash,frames}));
  return join(output_dir,'%06d.png');
}

export async function renderDrawSourceFrame(input) {
  const host=await openUnifiedDraw(input);
  const temporary=join(input.output_dir,'frame.png.partial');
  try{
    const frame=await host.seek({frame:input.frame,scale:input.scale,request_id:'thumbnail',includeGeometry:false});
    await writeFile(temporary,frame.png);
    await rename(temporary,join(input.output_dir,'frame.png'));
    return {frame:input.frame,sha256:hash(frame.png)};
  }finally{
    await rm(temporary,{force:true}).catch(()=>{});
    await host.close();
  }
}
