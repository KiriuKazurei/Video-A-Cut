import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {checkDraw,renderDraw,drawBrowser} from '../src/draw-runtime.mjs';
import {runTool,spawnMediaTool,probeMedia} from '../src/media.mjs';
import {EventEmitter,getEventListeners} from 'node:events';
import * as nodeModule from 'node:module';
import {fileURLToPath} from 'node:url';
import {createServer} from 'node:http';
import puppeteer from 'puppeteer-core';
import {guardPage} from '../src/draw-network.mjs';
import {spawn,execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {prepareImages} from '../src/draw-images.mjs';
import {drawRenderConcurrency,streamDrawFrames,hasCompleteDrawFrameCache,encodeDrawStream,drawFrameVisualSignature,prepareDrawFrameSource,renderUnifiedDraw} from '../src/unified-draw.mjs';
import {sequenceEncodeThreads} from '../src/sequence-encode.mjs';
const html='<!doctype html><html><head><style>body{margin:0;background:#101820}#root{position:relative;width:320px;height:180px;overflow:hidden}#box{position:absolute;top:60px;width:40px;height:40px;background:#ff8800}</style></head><body><div id="root" data-composition-id="root" data-width="320" data-height="180" data-duration="1"><div id="box"></div><span style="color:white">VAC draw</span></div><script>const tl=gsap.timeline({paused:true});tl.to("#box",{x:200,duration:1,ease:"none"},0);window.__timelines={root:tl};</script></body></html>';
const react='import React from "react";import {AbsoluteFill,useCurrentFrame} from "remotion";export default function Scene(){const frame=useCurrentFrame();return <AbsoluteFill style={{background:"#101820"}}><div style={{position:"absolute",top:60,left:frame*6,width:40,height:40,background:"#ff8800"}}/><span style={{color:"white"}}>VAC draw</span></AbsoluteFill>}';
export const composition=(engine='hyperframes')=>{const source=engine==='hyperframes'?html:react;return {id:'drawing',name:'Draw test',engine,source,width:320,height:180,fps:{num:30,den:1},duration_frames:30,revision:1,content_version:createHash('sha256').update(source).digest('hex')};};

test('Shotcraft variants render animation, project image inputs and sampled blur', {timeout: 180000}, async () => {
 const catalog=JSON.parse(await readFile(new URL('../../../../control-plane/internal/shotcraft/compiled.json',import.meta.url),'utf8'));
 const {openUnifiedDraw}=await import('../src/unified-draw.mjs');
 const root=join(process.env.VAC_TEST_OUTPUT,'draw','shotcraft');
 await mkdir(root,{recursive:true});
 const png=join(root,'input.png');
 await runTool('ffmpeg',['-v','error','-y','-f','lavfi','-i','color=c=lime:s=64x48','-frames:v','1','-threads','1',png]);
 const sha256=createHash('sha256').update(await readFile(png)).digest('hex');
 const assets=[{resource_id:'photo',path:png,sha256}];
 for(const [key, first, second] of [
  ['card-stack/card-stack',0,50],['row-embed/row-embed',10,55],['crane-rise-reveal/crane-rise-reveal',27,45],
  ['brand-ink-open/brand-ink-open',0,50],
 ]){
  const {source,duration_frames,image_aliases=[]}=catalog[key];
  const width=1920,height=1080,fps={num:30,den:1};
  const document={schema_version:1,canvas:{width,height,fps},duration_frames,
   sources:[{id:'source',engine:'remotion',source,image_bindings:image_aliases.map(id=>({id,resource_id:'photo',resource_sha256:sha256,x:0,y:0,width:64,height:48,dx:0,dy:0,from_frame:0,to_frame:0,mode:'source'}))}],
   nodes:[{id:'shot',kind:'source',source_id:'source',from:0,duration:duration_frames}]};
  const host=await openUnifiedDraw({document,assets,output_dir:join(root,key.split('/')[0])});
  try{
   const a=await host.seek({frame:first}),b=await host.seek({frame:second}),again=await host.seek({frame:first});
   assert.notDeepEqual(a.png,b.png,key+' must animate');
   assert.deepEqual(a.png,again.png,key+' must seek deterministically');
  }finally{await host.close();}
 }
});

test('Motion Canvas source uses native scene animation and supports backwards seek',async()=>{
 const {openUnifiedDraw}=await import('../src/unified-draw.mjs');
 const source='import {makeScene2D,Rect} from "@motion-canvas/2d";import {createRef} from "@motion-canvas/core";export default makeScene2D(function* (view){const box=createRef();view.add(<Rect ref={box} width={40} height={40} fill="#ff8800" x={-100}/>);yield* box().position.x(100,1);});';
 const c={...composition(),engine:'motion_canvas',source};
 assert.equal((await checkDraw({composition:c,deterministic:true})).valid,true);
 const host=await openUnifiedDraw({document:{schema_version:1,canvas:{width:320,height:180,fps:{num:30,den:1}},duration_frames:30,sources:[{id:'motion',engine:'motion_canvas',source}],nodes:[{id:'scene',kind:'source',source_id:'motion',from:0,duration:30,transform:{x:0,y:0,width:320,height:180}}]},output_dir:join(process.env.VAC_TEST_OUTPUT,'draw','motion-canvas')});
 try {const a=await host.seek({frame:0}),b=await host.seek({frame:20}),back=await host.seek({frame:0});assert.notDeepEqual(a.png,b.png);assert.deepEqual(a.png,back.png);} finally {await host.close();}
});

test('imported JPEG prepares without transcoding the original and preserves literal percent filenames',async()=>{
 assert(process.env.VAC_TEST_OUTPUT,'Use TestWorkspace');
 const root=join(process.env.VAC_TEST_OUTPUT,'draw','image-compat');await mkdir(root,{recursive:true});
 for(const extension of ['jpg','jpeg','jpe','jepg','png','webp','bmp','tif','tiff']){
  const path=join(root,'photo%03d.'+extension);
  await runTool('ffmpeg',['-v','error','-y','-f','lavfi','-i','color=c=lime:s=32x24','-frames:v','1','-threads','1',...(extension==='jepg'?['-c:v','mjpeg']:[]),'-f','image2','-update','1',path]);
  const digest=async file=>createHash('sha256').update(await readFile(file)).digest('hex'),sha256=await digest(path);
  const [image]=await prepareImages([{resource_id:'photo-'+extension,path,sha256}],join(root,extension),digest);
  assert.equal(await digest(path),sha256,'preparing must preserve the original');
  const stats=await runTool('ffmpeg',['-v','error','-i',image.path,'-frames:v','1','-vf','signalstats,metadata=print:file=-','-f','null','-']);
  assert(Number(stats.match(/YAVG=([\d.]+)/)?.[1])>120,'prepared image must retain the bright green pixels');
 }
});
test('draw check validates source, dimensions, explicit modules and timebase without running code',async()=>{
 for(const engine of ['hyperframes','remotion'])assert.equal((await checkDraw({composition:composition(engine)})).valid,true);
 await assert.rejects(checkDraw({composition:{...composition(),width:321}}),/specification/);
 await assert.rejects(checkDraw({composition:{...composition(),fps:{num:-30,den:-1}}}),/specification/);
 await assert.rejects(checkDraw({composition:{...composition(),source:html.replace('data-duration="1"','data-duration="invalid"')}}),/data-duration/);

 await assert.rejects(checkDraw({composition:{...composition('remotion'),source:'import fs from "node:fs";export default ()=>null;'}}),/Only react/);
 await assert.rejects(checkDraw({composition:{...composition('remotion'),source:'export default ()=>{fetch("http://127.0.0.1");return null;}'}}),/Unavailable/);
 await assert.rejects(checkDraw({composition:{...composition(),source:html.replace('<head>','<head><script src="https://example.com/x.js"></script>')}}),/resources/);
});

test('image source fallbacks cannot conceal an unbound photo alias',async()=>{
 const c={...composition('remotion'),source:'import React from "react";export default function Scene({images}){return <div>{images?.water?.src||"gradient fallback"}</div>}'};
 await assert.rejects(checkDraw({composition:c}),/water.*not bound|not bound.*water/i);
 c.images=[{id:'water',resource_id:'photo',resource_sha256:'a'.repeat(64),x:0,y:0,width:320,height:180,dx:0,dy:0,from_frame:0,to_frame:0,mode:'source'}];
 assert.equal((await checkDraw({composition:c})).valid,true);
});

for(const engine of ['remotion','hyperframes'])test('dynamic image alias cannot silently fall back when previewing '+engine, {timeout:60000}, async()=>{
 const {openUnifiedDraw}=await import('../src/unified-draw.mjs');
 const root=join(process.env.VAC_TEST_OUTPUT,'draw','dynamic-image-alias',engine);await mkdir(root,{recursive:true});
 const source=engine==='remotion'?'import React from "react";export default function Scene({images}){const name="missing";return <div>{images[name]?.src||"fallback"}</div>}':'<!doctype html><html><head></head><body><div id="root" data-composition-id="scene" data-width="320" data-height="180" data-duration="0.03333333333333333"></div><script>const name="missing";window.vacImages[name]?.src;const tl=gsap.timeline({paused:true});tl.to({},{duration:1/30});window.__timelines={scene:tl};</script></body></html>';
 const document={schema_version:1,canvas:{width:320,height:180,fps:{num:30,den:1}},duration_frames:1,preset:'auto',
  sources:[{id:'source',engine,source}],nodes:[{id:'scene',kind:'source',source_id:'source',from:0,duration:1}]};
 const host=await openUnifiedDraw({document,assets:[],output_dir:root});
 try{await assert.rejects(host.seek({frame:0,revision:'missing',request_id:'missing'}),/missing.*not bound|not bound.*missing/i);}finally{await host.close();}
});
for(const engine of ['hyperframes','remotion']){
 test('real '+engine+' renders frame-driven code with verified pixels and cache',{timeout:360000},async()=>{
  assert(process.env.VAC_TEST_OUTPUT,'Use TestWorkspace');
  const root=join(process.env.VAC_TEST_OUTPUT,'draw',engine);await mkdir(root,{recursive:true});const c=composition(engine);
  const report=await renderDraw({composition:c,output_dir:root});assert.equal(report.frames,30);assert.equal(report.width,320);assert.equal(report.height,180);assert.equal(report.engine,engine);assert.equal(report.duration,1);
  const movie=join(root,'program.mp4'),frame=async at=>{
   const text=await runTool('ffmpeg',['-v','error','-ss',String(at),'-i',movie,'-frames:v','1','-vf','crop=16:16:12:70,signalstats,metadata=print:file=-','-f','null','-']);return Number(text.match(/YAVG=([\d.]+)/)?.[1]);
  };
  const first=await frame(0),later=await frame(.8);assert(first>later+35,'the source program must move the orange box, not repeat a static frame');
  for(const [name,at] of [['first',0],['later',.8]])await runTool('ffmpeg',['-v','error','-y','-ss',String(at),'-i',movie,'-frames:v','1',join(root,name+'.png')]);
  assert.deepEqual(await renderDraw({composition:c,output_dir:root}),report);
  await writeFile(join(root,'verification.json'),JSON.stringify({report,pixels:{first,later},human_acceptance:'not_checked'},null,2));
  assert.equal(JSON.parse(await readFile(join(root,'program.json'),'utf8')).sha256,report.sha256);
 });
}

test('browser runtime blocks computed external requests and popups before source execution',{timeout:30000},async()=>{
 let externalHits=0,browser;
 const external=createServer((req,res)=>{externalHits++;res.setHeader('Access-Control-Allow-Origin','*');res.end('outside');});
 const owned=createServer((req,res)=>{res.setHeader('Content-Type','text/html');res.end('<!doctype html><html><body>Owned render document</body></html>');});
 const {listenDrawServer}=await import('../src/draw-network.mjs');assert.equal(typeof listenDrawServer,'function');
 await listenDrawServer(external);await listenDrawServer(owned);
 assert(owned.address().port>=49152&&owned.address().port<=65535,'drawing origin must avoid browser-restricted low ports such as 10080');
 try{
  browser=await puppeteer.launch({executablePath:drawBrowser(),headless:true});
  const page=await guardPage(await browser.newPage());
  const response=await page.goto('http://127.0.0.1:'+owned.address().port);
  assert.match(response.headers()['content-security-policy'],/sandbox allow-scripts allow-same-origin/);
  const outside='http://127.0.0.1:'+external.address().port+'/should-not-arrive';
  const blocked=await page.evaluate(async url=>{
   let request=false;try{await window['fet'+'ch'](url);request=true;}catch{}
   const popup=window.open(url,'_blank');
   return {request,popup:popup!==null};
  },outside);
  assert.deepEqual(blocked,{request:false,popup:false});
  assert.equal(externalHits,0);
 }finally{
  if(browser)await browser.close();
  await Promise.all([new Promise(done=>external.close(done)),new Promise(done=>owned.close(done))]);
 }
});


for(const engine of ['hyperframes','remotion']){
 test('imported image instances and source references render position, size and displacement in '+engine,{timeout:360000},async()=>{
  assert(process.env.VAC_TEST_OUTPUT,'Use TestWorkspace');
  const root=join(process.env.VAC_TEST_OUTPUT,'draw','images-'+engine);await mkdir(root,{recursive:true});
  const original=join(root,'imported.png');
  await runTool('ffmpeg',['-v','error','-y','-f','lavfi','-i','color=c=lime:s=100x60','-frames:v','1','-threads','1',original]);
  const sha=createHash('sha256').update(await readFile(original)).digest('hex');
  for(const mode of ['layer','source']){
   const layer={id:'hero',resource_id:'image-current-project',resource_sha256:sha,x:10,y:120,width:80,height:40,dx:180,dy:0,from_frame:0,to_frame:29,fit:'fill',opacity:1,mode};
   const c={...composition(engine),images:[layer,{...layer,id:'stamp',mode:'layer',x:260,y:10,width:20,height:20,dx:0,dy:0,from_frame:0,to_frame:0}]};
   if(mode==='source'){
    c.source=engine==='remotion'
     ?'import React from "react";import {AbsoluteFill,Img,useCurrentFrame} from "remotion";export default function Scene({images}){const a=images.hero,frame=useCurrentFrame(),p=Math.max(0,Math.min(1,(frame-a.from_frame)/(a.to_frame-a.from_frame)));return <AbsoluteFill style={{background:"#101820"}}><Img src={a.src} style={{position:"absolute",left:a.x+a.dx*p,top:a.y+a.dy*p,width:a.width,height:a.height,objectFit:a.fit}}/></AbsoluteFill>}'
     :'<!doctype html><html><head><style>body{margin:0;background:#101820}#root{position:relative;width:320px;height:180px;overflow:hidden}</style></head><body><div id="root" data-composition-id="root" data-width="320" data-height="180" data-duration="1"><img id="photo" src="vac-image:hero"></div><script>const a=window.vacImages.hero;Object.assign(document.getElementById("photo").style,{position:"absolute",left:a.x+"px",top:a.y+"px",width:a.width+"px",height:a.height+"px",objectFit:a.fit});const tl=gsap.timeline({paused:true});tl.fromTo("#photo",{x:0},{x:a.dx,duration:(a.to_frame-a.from_frame)/30,ease:"none"},0);window.__timelines={root:tl};</script></body></html>';
   }
   c.content_version=createHash('sha256').update(JSON.stringify({source:c.source,images:c.images})).digest('hex');
   const output=join(root,mode),input={composition:c,output_dir:output,assets:[{resource_id:layer.resource_id,sha256:sha,path:original}]};
   const report=await renderDraw(input);
   assert.equal(report.frames,30);assert.equal(report.images.length,1);assert.equal(report.images[0].sha256,sha);
   const sample=async (at,crop='12:12:20:130')=>{
    const result=await runTool('ffmpeg',['-v','error','-ss',String(at),'-i',join(output,'program.mp4'),'-frames:v','1','-vf','crop='+crop+',signalstats,metadata=print:file=-','-f','null','-']);
    return Number(result.match(/YAVG=([\d.]+)/)?.[1]);
   };
   const first=await sample(0),later=await sample(.8);assert(first>later+50,mode+' must move the imported green picture out of its first bounds');
   const stampFirst=await sample(0,'12:12:264:14'),stampLater=await sample(.8,'12:12:264:14'),outside=await sample(0,'8:8:94:130'),below=await sample(0,'8:8:20:164');
   assert(stampFirst>120&&Math.abs(stampFirst-stampLater)<3,'another instance of the same original must remain static');
   assert(first>outside+50&&first>below+50,'requested image width and height must bound its pixels');

   for(const [name,at] of [['first',0],['later',.8]])await runTool('ffmpeg',['-v','error','-y','-ss',String(at),'-i',join(output,'program.mp4'),'-frames:v','1',join(output,name+'.png')]);
   await writeFile(join(output,'verification.json'),JSON.stringify({engine,mode,report,pixels:{first,later,stampFirst,stampLater,outside,below},human_acceptance:'not_checked'},null,2));
   if(mode==='layer'){
    const invalid={...c,images:[{...layer,resource_id:'outside-project'}]};
    await assert.rejects(renderDraw({...input,composition:invalid}),/missing or changed/);
   }
  }
 });
}

// Observe real GUI-browser windows and process exit, including source failure.
test('Remotion Chrome stays headless and closes its owned browser after success and source failure',{timeout:120000,skip:process.platform!=='win32'},async()=>{
 const chrome=process.env.CHROME||['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].find(existsSync);
 if(!chrome||!existsSync(chrome)||/msedge/i.test(chrome))throw Error('Installed Chrome required for Windows lifecycle acceptance; Edge is prohibited');
 const powershell='C:/Program Files/PowerShell/7/pwsh.exe';
 const observerFile=join(process.env.VAC_TEST_OUTPUT,'draw','lifecycle','observer-state.txt');await mkdir(join(process.env.VAC_TEST_OUTPUT,'draw','lifecycle'),{recursive:true});await writeFile(observerFile,'running');
 const watch=String.raw`
Add-Type 'using System;using System.Text;using System.Runtime.InteropServices;public static class DrawWindows {public delegate bool Callback(IntPtr w,IntPtr p);[DllImport("user32.dll")]public static extern bool EnumWindows(Callback c,IntPtr p);[DllImport("user32.dll")]public static extern bool IsWindowVisible(IntPtr w);[DllImport("user32.dll")]public static extern uint GetWindowThreadProcessId(IntPtr w,out uint p);[DllImport("user32.dll",CharSet=CharSet.Unicode)]public static extern int GetWindowText(IntPtr w,StringBuilder s,int n);}'
$roots=@{};$visible=[Collections.Generic.List[object]]::new();$clock=[Diagnostics.Stopwatch]::StartNew();$stateFile=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__STATE_PATH__'))
while((Get-Content -LiteralPath $stateFile -Raw).Trim() -ne 'finished' -and $clock.Elapsed.TotalSeconds -lt 100){
 $owners=@(Get-CimInstance Win32_Process | Where-Object {$_.ParentProcessId -eq __NODE_PID__ -and $_.Name -eq 'chrome.exe'})
 foreach($owner in $owners){if($owner.CommandLine -or -not $roots.ContainsKey($owner.ProcessId)){$roots[$owner.ProcessId]=@{pid=$owner.ProcessId;command=$owner.CommandLine}}}
 [DrawWindows]::EnumWindows({param($w,$p) $id=[uint32]0;[void][DrawWindows]::GetWindowThreadProcessId($w,[ref]$id);if($roots.ContainsKey([uint32]$id) -and [DrawWindows]::IsWindowVisible($w)){$title=[Text.StringBuilder]::new(256);[void][DrawWindows]::GetWindowText($w,$title,256);$visible.Add(@{pid=$id;title=$title.ToString()})};return $true},[IntPtr]::Zero)|Out-Null
 Start-Sleep -Milliseconds 250
}
@{roots=@($roots.Values);visible=@($visible.ToArray())}|ConvertTo-Json -Depth 5 -Compress
`.replace('__NODE_PID__',String(process.pid)).replace('__STATE_PATH__',Buffer.from(observerFile).toString('base64'));
 const monitor=spawn(powershell,['-Command',watch],{windowsHide:true});let stdout='',stderr='';monitor.stdout.on('data',b=>stdout+=b);monitor.stderr.on('data',b=>stderr+=b);const monitorDone=new Promise((done,fail)=>{monitor.once('error',fail);monitor.once('close',code=>code===0?done():fail(Error(stderr)));});
 const previous=process.env.VAC_DRAW_BROWSER;process.env.VAC_DRAW_BROWSER=chrome;
 let failure;
 try{
  const base=join(process.env.VAC_TEST_OUTPUT,'draw','lifecycle');
  const c=composition('remotion');c.content_version=createHash('sha256').update('lifecycle-success-'+Date.now()).digest('hex');
  await renderDraw({composition:c,output_dir:join(base,'success')});
  const bad={...c,source:'export default function Scene(){throw new Error("intentional lifecycle failure");}',content_version:createHash('sha256').update('lifecycle-failure').digest('hex')};
  await assert.rejects(renderDraw({composition:bad,output_dir:join(base,'failure')}),/intentional lifecycle failure/);
 }catch(error){failure=error;}finally{if(previous===undefined)delete process.env.VAC_DRAW_BROWSER;else process.env.VAC_DRAW_BROWSER=previous;await writeFile(observerFile,"finished");await monitorDone;}
 const audit=JSON.parse(stdout.trim());await writeFile(join(process.env.VAC_TEST_OUTPUT,'draw','lifecycle','verification.json'),JSON.stringify({audit,stage:'observed_before_assertions',success_and_failure:!failure},null,2));assert(audit.roots.length>=2,'observer must witness both success and failure browser processes');assert.deepEqual(audit.visible,[],'background render must never create a visible task-switcher window');
 for(const root of audit.roots){assert.match(root.command,/--headless=new/);assert(!/--headless=old/.test(root.command));}
 const remaining=JSON.parse(execFileSync(powershell,['-Command',`$ids=@(${audit.roots.map(r=>r.pid).join(',')});ConvertTo-Json -InputObject @(Get-Process -Id $ids -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id) -Compress`],{encoding:'utf8',windowsHide:true}).trim());assert.deepEqual(remaining,[],'every witnessed browser must exit');
 await writeFile(join(process.env.VAC_TEST_OUTPUT,'draw','lifecycle','verification.json'),JSON.stringify({audit,remaining,success_and_failure:!failure},null,2));
 if(failure)throw failure;
});

test('unified frame host seeks native HyperFrames, React and imported images together, including alpha and reverse seeks',{timeout:180000},async()=>{
 const {openUnifiedDraw}=await import('../src/unified-draw.mjs');
 const output=join(process.env.VAC_TEST_OUTPUT,'draw','unified');await mkdir(output,{recursive:true});
 const image=join(output,'background.png');
 await runTool('ffmpeg',['-v','error','-y','-f','lavfi','-i','color=c=0x204020:s=320x180','-frames:v','1','-pix_fmt','rgba',image]);
 const bytes=await readFile(image),sha=createHash('sha256').update(bytes).digest('hex');
 const document={schema_version:1,canvas:{width:320,height:180,fps:{num:30,den:1}},duration_frames:30,preset:'auto',sources:[
  {id:'html',engine:'hyperframes',source:'<!doctype html><html><head><style>body{margin:0;background:transparent}#root{position:relative;width:320px;height:180px}#box{position:absolute;left:0;top:30px;width:40px;height:40px;background:#ff0000}#badge{position:absolute;left:280px;top:10px;width:20px;height:20px;background:white}</style></head><body><div id="root" data-composition-id="html" data-width="320" data-height="180" data-duration="1"><div id="box" class="clip" data-start="0" data-duration="1"></div><div id="badge" class="clip" data-start="0.2" data-duration="0.4"></div></div><script>const tl=gsap.timeline({paused:true});tl.to("#box",{x:200,duration:1,ease:"none"});window.__timelines.html=tl;</script></body></html>'},
  {id:'react',engine:'remotion',source:'import React from "react";import {useCurrentFrame} from "remotion";export default function Chart(){const f=useCurrentFrame();return <div style={{position:"absolute",left:40,top:100,width:10+f*2,height:30,background:"rgba(0,0,255,0.5)"}}/>;}'}
 ],nodes:[
  {id:'image',kind:'image',resource_id:'source-image',from:0,duration:30,transform:{x:0,y:0,width:320,height:180}},
  {id:'web',kind:'source',source_id:'html',from:0,duration:30},
  {id:'chart',kind:'source',source_id:'react',from:0,duration:30}
 ]};
 const host=await openUnifiedDraw({document,assets:[{resource_id:'source-image',path:image,sha256:sha}],output_dir:output});
 const hashes=new Map(),frames=[];
 const rgba=png=>execFileSync('ffmpeg',['-v','error','-i','pipe:0','-f','rawvideo','-pix_fmt','rgba','pipe:1'],{input:png,windowsHide:true,maxBuffer:320*180*4+1024});
 const pixel=(data,x,y)=>[...data.subarray((y*320+x)*4,(y*320+x)*4+4)];
 try{
  for(const frame of [0,15,29,2,15,0]){
   const result=await host.seek({frame,revision:'first',request_id:'seek-'+frames.length});
   assert.equal(result.frame,frame);assert.equal(result.revision,'first');assert.equal(result.request_id,'seek-'+frames.length);
   assert.deepEqual(result.engines,['hyperframes','remotion']);
   assert.equal(result.hyperframes_protocol,'native-player-renderSeek');
   const digest=createHash('sha256').update(result.png).digest('hex');if(hashes.has(frame))assert.equal(digest,hashes.get(frame),'same requested frame must reproduce after reverse/random seeks');hashes.set(frame,digest);
   const data=rgba(result.png);frames.push({frame,sha256:digest});
   if(frame===0){assert(pixel(data,10,40)[0]>220);assert(pixel(data,65,110)[2]<80);assert(pixel(data,285,15)[0]<80);}
   if(frame===15){assert(pixel(data,110,40)[0]>220);assert(pixel(data,10,40)[0]<80);assert(pixel(data,65,110)[2]>120);assert(pixel(data,285,15)[0]>220);}
   if(frame===29)assert(pixel(data,285,15)[0]<80);
   await writeFile(join(output,'frame-'+frame+'.png'),result.png);
  }
  for(const frame of [15,0,29,15]){
   const batch=await host.seek({frame,includeGeometry:false});
   assert.deepEqual(Object.keys(batch).sort(),['frame','png']);
   assert.equal(createHash('sha256').update(batch.png).digest('hex'),hashes.get(frame),'batch and interactive pixels differ at '+frame);
  }
  await host.update({...document,nodes:document.nodes.filter(n=>n.id!=='image')});
  const transparent=await host.seek({frame:15,revision:'transparent',request_id:'alpha'}),data=rgba(transparent.png);
  assert.equal(pixel(data,5,170)[3],0,'background must remain transparent');
  assert(Math.abs(pixel(data,65,110)[3]-128)<=1,'React foreground alpha must survive the shared canvas');
  await writeFile(join(output,'transparent.png'),transparent.png);
  await writeFile(join(output,'verification.json'),JSON.stringify({frames,alpha:{clear:pixel(data,5,170),foreground:pixel(data,65,110)},engines:transparent.engines,native_hyperframes:true,human_acceptance:'not_checked'},null,2));
  const native24={...document,sources:[{...document.sources[0],canvas:{width:320,height:180,fps:{num:24,den:1}},duration_frames:24}],nodes:[{id:'native24',kind:'source',source_id:'html',from:0,duration:30}]};
  await host.update(native24);const exact=await host.seek({frame:2,request_id:'native24'}),mapped=rgba(exact.png);
  assert(pixel(mapped,47,40)[0]>220,'native 24fps source must seek exact 1/24 second without snapping to its runtime default 30fps');
  await host.update({...document,nodes:[{id:'group',kind:'group',from:2,duration:10,speed:{num:2,den:1},transform:{x:10,y:0,width:320,height:180}},{id:'child',kind:'source',source_id:'html',parent_id:'group',from:0,duration:20}]});
  const grouped=rgba((await host.seek({frame:3,request_id:'group'})).png);assert(pixel(grouped,26,40)[0]>220,'source must seek its nested group local frame, not the global frame');
  await host.update({...document,nodes:[{id:'mask',kind:'mask',shape:'ellipse',from:0,duration:30,transform:{x:0,y:20,width:60,height:60}},{id:'masked-html',kind:'source',source_id:'html',parent_id:'mask',from:0,duration:30},{id:'masked-react',kind:'source',source_id:'react',parent_id:'mask',from:0,duration:30,transform:{x:0,y:-80}}]});
  const maskFrame=await host.seek({frame:0,request_id:'cross-mask'}),masked=rgba(maskFrame.png);assert(pixel(masked,20,55)[0]>220);assert.equal(pixel(masked,2,76)[3],0,'mask must clip native HTML pixels across its document boundary');assert(Math.abs(pixel(masked,45,50)[3]-128)<=1,'React alpha must survive the shared cross-source mask');await writeFile(join(output,'cross-source-mask.png'),maskFrame.png);
  const initial=host.diagnostics();
  const changed=structuredClone(document);changed.sources.push({id:'unused-react',engine:'remotion',source:'export default ()=>null;'});
  await host.update(changed);const added=host.diagnostics();assert.equal(added.source_compiles.react,initial.source_compiles.react);
  changed.sources[1].source=changed.sources[1].source.replace('0,0,255','0,255,255');await host.update(changed);
  const updated=host.diagnostics();assert.equal(updated.source_compiles.react,added.source_compiles.react+1);assert.equal(updated.source_compiles['unused-react'],added.source_compiles['unused-react']);assert.equal(updated.host_loads,1,'source edits must not reload unaffected native iframe/runtime contexts');
  const edited=rgba((await host.seek({frame:15,request_id:'one-source-edit'})).png);assert(pixel(edited,65,110)[1]>120,'changed React source must update actual pixels');
  changed.nodes[0].hidden=true;changed.sources[0].source=changed.sources[0].source.replace('</body>','<img src="vac-image:image" style="position:absolute;left:0;top:150px;width:20px;height:20px"/></body>');await host.update(changed);
  const referenced=rgba((await host.seek({frame:15,request_id:'owned-image'})).png);assert.equal(pixel(referenced,10,160)[3],255,'opaque-origin HTML must resolve an owned image URL');assert(pixel(referenced,10,160)[1]>50);
  assert.equal(host.diagnostics().asset_transport,'owned-http');assert(host.diagnostics().resource_manifest_bytes<2_000_000,'full image bytes must never be duplicated into CDP frame messages');

 }finally{await host.close();}
});

test('drawing signatures follow local source frames, activation and interpolated position and opacity',()=>{
 const document={canvas:{fps:{num:24,den:1}},sources:[{id:'s',canvas:{fps:{num:12,den:1}}}],
  nodes:[{kind:'source',id:'layer',source_id:'s',from:1,duration:6}]};
 const sig=frame=>drawFrameVisualSignature(document,frame);
 assert.equal(sig(0),sig(7));
 assert.notEqual(sig(0),sig(1));
 assert.equal(sig(1),sig(2));
 assert.notEqual(sig(2),sig(3));
 const key=frame=>({frame,x:1,y:2,opacity:1});
 const keys=document.nodes[0].keyframes=[key(0),key(2),key(4)];
 assert.equal(sig(1),sig(2),'flat keyframes');
 for(const property of ['x','y','opacity']){
  keys[2]={...key(4),[property]:0};
  assert.notEqual(sig(3),sig(4),property+' changes inside a single source frame');
 }
});

const movingDocument=(duration_frames=48)=>({
 schema_version:1,canvas:{width:320,height:180,fps:{num:30,den:1}},duration_frames,
 sources:[{id:'s',engine:'remotion',source:react}],
 nodes:[{id:'n',kind:'source',source_id:'s',from:0,duration:duration_frames}]
});

test('drawRenderConcurrency clamps overrides and avoids short-lived pages',()=>{
 const before=process.env.VAC_DRAW_CONCURRENCY;
 try {
  delete process.env.VAC_DRAW_CONCURRENCY;
  const normal=drawRenderConcurrency(undefined,1800);
  assert.ok(normal>=1&&normal<=4);
  assert.equal(drawRenderConcurrency(8,7),1);
  assert.equal(drawRenderConcurrency(8,8),2);
  assert.equal(drawRenderConcurrency(99,1800),8);
  assert.equal(drawRenderConcurrency(-2,1800),1);
  process.env.VAC_DRAW_CONCURRENCY='6';
  assert.equal(drawRenderConcurrency(undefined,48),6);
  assert.equal(drawRenderConcurrency(3,48),3);
  process.env.VAC_DRAW_CONCURRENCY='   ';
  assert.equal(drawRenderConcurrency(undefined,1800),normal);
 } finally {
  if(before===undefined)delete process.env.VAC_DRAW_CONCURRENCY;
  else process.env.VAC_DRAW_CONCURRENCY=before;
 }
});

test('streamDrawFrames bounds in-flight seeks behind slow writes and orders out-of-order chunks',{timeout:5000},async()=>{
 const completed=[],output=[],seen=[[],[],[]];
 let claimed=0,peak=0,closed=0;
 const openHost=async({pages})=>{
  assert.equal(pages,3);
  return {workers:seen.map(log=>({async seek({frame}){
   log.push(frame);
   peak=Math.max(peak,++claimed-output.length);
   if(frame===0)await new Promise(resolve=>setTimeout(resolve,15));
   completed.push(frame);
   return {png:Buffer.from([frame])};
  }})),close:async()=>{closed++;}};
 };
 await streamDrawFrames({document:movingDocument(80),concurrency:3,openHost,async writeFrame(png,frame){
  if(frame%8===0)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(png[0],frame);
  output.push(frame);
 }});
 assert.notEqual(completed[0],0);
 assert.equal(peak,24);
 assert.equal(closed,1);
 assert.deepEqual(output,Array.from({length:80},(_,i)=>i));
 for(const log of seen)assert.ok(log.length&&log.every((f,i)=>!i||f>log[i-1]));
});

test('streamDrawFrames validates ranges and reuses adjacent equivalent frames on a legacy host',async()=>{
 const document={duration_frames:14,nodes:[]},seeks=[],output=[];
 const options={document,from:2,to:18,step:2,openHost:async()=>({
  seek:async({frame,includeGeometry})=>{assert.equal(includeGeometry,false);seeks.push(frame);return {png:Buffer.from([frame])};},close:async()=>{}
 }),writeFrame:(png,frame)=>{assert.equal(png[0],2);output.push(frame);}};
 for(const invalid of [{from:1},{step:0},{to:2},{to:NaN},{document:{duration_frames:1.2}}])
  await assert.rejects(streamDrawFrames({...options,...invalid}),/Invalid drawing frame range/);
 await streamDrawFrames(options);
 assert.deepEqual(seeks,[2]);assert.deepEqual(output,[2,4,6,8,10,12]);
});

test('streamDrawFrames unwinds waiting producers and consumers on failure and cancellation',{timeout:5000},async()=>{
 for(const mode of ['seek','write','cancel']){
  const controller=new AbortController(),reason=Error(mode);
  let closed=0,active=0;
  const openHost=async()=>({workers:[0,1].map(()=>({async seek({frame}){
   active++;
   try {
    await new Promise(resolve=>setImmediate(resolve));
    if(mode==='seek'&&frame===9)throw reason;
    return {png:Buffer.alloc(1)};
   } finally {active--;}
  }})),close:async()=>{assert.equal(active,0);closed++;}});
  await assert.rejects(streamDrawFrames({document:movingDocument(),signal:controller.signal,concurrency:2,openHost,
   async writeFrame(){
    if(mode==='write')throw reason;
    if(mode==='cancel')setImmediate(()=>controller.abort(reason));
    await new Promise(()=>{});
   }}),error=>error===reason);
  assert.equal(closed,1);
 }
});

test('drawing PNG slices share a bounded writer and publish every frame after parallel seeks',async()=>{
 const output_dir=await mkdtemp(join(process.env.VAC_TEST_OUTPUT,'slices-'));
 const options={document:movingDocument(24),output_dir,concurrency:3};
 const logs=[[],[],[]];let active=0,peak=0,closed=0;
 const openHost=async({pages})=>{
  assert.equal(pages,3);
  return {workers:logs.map(log=>({async seek({frame,includeGeometry}){
   assert.equal(includeGeometry,false);
   peak=Math.max(++active,peak);
   await new Promise(resolve=>setImmediate(resolve));
   active--;log.push(frame);return {png:Buffer.from([frame])};
  }})),close:async()=>{closed++;}};
 };
 assert.equal(await hasCompleteDrawFrameCache(options),false);
 const {signal}=new AbortController();
 await assert.rejects(prepareDrawFrameSource({...options,signal},{openHost:async()=>{throw Error('open failed');}}),/open failed/);
 assert.equal(getEventListeners(signal,'abort').length,0);
 await prepareDrawFrameSource(options,{openHost});
 assert.equal(peak,3);assert.equal(closed,1);
 for(const [i,log] of logs.entries())assert.deepEqual(log,Array.from({length:8},(_,j)=>i*8+j));
 const {frames}=JSON.parse(await readFile(join(output_dir,'.draw-cache.json')));
 assert.equal(Object.keys(frames).length,24);
 for(let i=0;i<24;i++){
  const name=String(i).padStart(6,'0')+'.png',png=await readFile(join(output_dir,name));
  assert.deepEqual(png,Buffer.from([i]));
  assert.deepEqual(frames[name],{size:1,sha256:createHash('sha256').update(png).digest('hex')});
 }
 assert.equal(await hasCompleteDrawFrameCache(options),true);
 await writeFile(join(output_dir,'000010.png'),Buffer.from([99]));
 assert.equal(await hasCompleteDrawFrameCache(options),false);
});

test('unified tab pool guards each page and cleans up partially initialized shared browsers',{timeout:30000},async t=>{
 // Use a fresh module cache for the two opens, independent of preceding browser tests.
 const target=import.meta.resolve('../src/unified-draw.mjs?scene-cache');
 const spy='data:text/javascript,'+encodeURIComponent(`
  import {build as compile} from ${JSON.stringify(import.meta.resolve('esbuild'))};
  export const entries=[];
  export function build(options){
   if(options.entryPoints)entries.push(...options.entryPoints);
   return compile(options);
  }
 `);
 const {entries}=await import(spy);
 const hook=nodeModule.registerHooks?.({resolve(specifier,context,next){
  if(context.parentURL===target&&specifier==='esbuild')return {url:spy,shortCircuit:true};
  return next(specifier,context);
 }});
 let openUnifiedDraw;
 try{({openUnifiedDraw}=await import(target));}finally{hook?.deregister();}
 const output_dir=await mkdtemp(join(process.env.VAC_TEST_OUTPUT,'tabs-'));
 const document=movingDocument(24);
 for(const fail of [true,false]){
  const pages=[];
  const browser={connected:true,async newPage(){
   const index=pages.length,session=new EventEmitter(),commands=[];
   session.send=async name=>{
    commands.push(name);
    if(fail&&index===1&&name==='Fetch.enable')throw Error('guard setup failed');
   };
   const page=Object.assign(new EventEmitter(),{
    commands,closed:false,installs:0,scales:[],snapshots:[],
    async createCDPSession(){return session;},
    async goto(origin){this.origin=origin;},async waitForFunction(){},
    async setViewport(size){this.size=size;},viewport(){return this.size;},
    async addScriptTag(){this.installs++;},
    async evaluate(fn,arg){
     if(typeof arg==='number')this.scales.push(arg);
     if(arg?.key)this.snapshots.push(arg);
     return [];
    },
    async screenshot(){return new Uint8Array([0,112,110,103,0]).subarray(1,4);},
    isClosed(){return this.closed;},async close(){this.closed=true;}
   });
   pages.push(page);
   return page;
  }};
  const opening=openUnifiedDraw({document,output_dir,browser,pages:3});
  if(fail)await assert.rejects(opening,/guard setup failed/);
  else {
   const host=await opening;
   try {
    assert.equal(host.diagnostics().pages,3);
    assert.deepEqual(host.diagnostics().source_compiles,{s:1});
    const seek=frame=>Promise.all(host.workers.map(w=>w.seek({frame,scale:.5})));
    const first=await seek(0);
    assert.deepEqual(first[0].geometry,[]);
    assert.deepEqual(first[0].engines,['remotion']);
    const batch=await host.seek({frame:2,scale:.5,includeGeometry:false});
    assert.deepEqual(batch,{frame:2,png:Buffer.from('png')});
    assert.equal(pages[0].snapshots[1].includeGeometry,false);
    assert.equal('document' in pages[0].snapshots[1],false);
    assert.equal('resources' in pages[0].snapshots[1],false);
    const updated=host.update({...document,seed:7});
    await Promise.all([updated,seek(1)]);
    for(const page of pages){
     assert.equal(page.installs,1);
     assert.deepEqual(page.scales,[.5]);
     assert.ok(page.snapshots[0].resources);
     assert.equal(page.snapshots[0].includeGeometry,true);
     assert.equal(page.snapshots.at(-1).resources,undefined);
     assert.equal(page.snapshots.at(-1).document.seed,7);
    }
   } finally {await host.close();}
  }
  assert.equal(pages.length,3);
  assert.ok(pages.every(p=>p.closed&&p.commands.includes('Fetch.enable')));
  assert.equal(new Set(pages.filter(p=>p.origin).map(p=>p.origin)).size,1);
 }
 if(hook)assert.deepEqual(entries,[fileURLToPath(new URL('../src/unified-scene.jsx',import.meta.url))]);
 else t.diagnostic('Node lacks registerHooks, checking both hosts without esbuild call counts');
});

test('WebGL sequence frame session decodes video without writing intermediate PNGs',{timeout:60000},async()=>{
 const {createSequenceFrameSession}=await import('../src/sequence-frame-session.mjs');
 const output_dir=await mkdtemp(join(process.env.VAC_TEST_OUTPUT,'gpu-'));
 const path=fileURLToPath(new URL('../fixtures/media/clip_01.mp4',import.meta.url));
 const clip={id:'clip',resource_id:'video',stream_index:0,at:0,duration:6,
  source_in:{value:0,scale:30},source_out:{value:6,scale:30},speed:1,effects:{scale:1,transition:0}};
 const sequence={id:'seq',width:320,height:180,fps:{num:30,den:1},sample_rate:48000,
  tracks:[{id:'v',kind:'video',clips:[clip]}],markers:[],groups:[]};
 const resources=[{id:'video',kind:'video',path,metadata:{streams:[{index:0,codec_type:'video'}]}}];
 const input={sequence,resources,frame:0,content_version:'gpu'};
 const session=await createSequenceFrameSession({output_dir,prefetch_frames:1});
 try{
  const cold=await session.render(input);
  assert.equal(cold.diagnostics.backend,'webgl2',cold.diagnostics.fallback_reason);
  assert.match(cold.image,/^data:image\/png;base64,iVBOR/);
  const warm=await session.render(input);
  assert.equal(warm.image,cold.image);
  assert.equal(warm.diagnostics.frame_cache_hits,1);
  assert.equal(warm.diagnostics.cache_bytes,cold.diagnostics.cache_bytes);
  await session.prefetch(input);
  assert.equal(session.diagnostics().prefetched_frames,1);
  assert.equal(session.diagnostics().backend,'webgl2');
  assert.deepEqual((await readdir(output_dir)).filter(name=>/^(?:input-\d+|decoded)\.png$/.test(name)),[]);
 }finally{await session.close();}
});

test('unified stream cancellation closes the host and reaps the encoder before stage removal',{timeout:15000},async()=>{
 const output_dir=await mkdtemp(join(process.env.VAC_TEST_OUTPUT,'cancel-'));
 const controller=new AbortController(),reason=Error('cancel render');
 let closed=0;
 const openHost=async()=>({async seek(){controller.abort(reason);return {png:Buffer.alloc(1)};},async close(){closed++;}});
 await assert.rejects(renderUnifiedDraw({composition:{document:movingDocument()},signal:controller.signal,output_dir},{openHost}),
  error=>error===reason);
 assert.equal(closed,1);
 assert.deepEqual(await readdir(output_dir),[]);
});

test('media pipe abort and early FFmpeg exit close stdin and stop drawing',{timeout:15000},async()=>{
 const ff=spawnMediaTool('ffmpeg',['-v','error','-f','image2pipe','-vcodec','png','-i','pipe:0','-f','null','-'],{pipeStdin:true});
 const reason=Error('stop pipe');
 ff.abort(reason);
 await assert.rejects(ff.done,error=>error===reason);
 assert.equal(ff.stdin.destroyed,true);
 let closed=0,seeks=0;
 await assert.rejects(encodeDrawStream(['-v','error','-invalid-vac-encoder-option'],{
  document:movingDocument(1800),timeoutMs:10000,concurrency:1,
  openHost:async()=>({async seek(){
   seeks++;await new Promise(resolve=>setTimeout(resolve,5));return {png:Buffer.alloc(256*1024)};
  },close:async()=>{closed++;}})
 }),/ffmpeg exited/i);
 assert.equal(closed,1);assert.ok(seeks<1800);
 const aborted=new AbortController();aborted.abort(Error('pre-aborted'));
 const pending=runTool('ffmpeg',['-version'],{signal:aborted.signal});
 assert.equal(typeof pending?.then,'function','runTool must reject asynchronously on pre-aborted signals');
 await assert.rejects(pending,/pre-aborted/);
});

test('unified image2pipe with two pages matches single-page disk pixels and frame count',{timeout:120000},async()=>{
 const root=await mkdtemp(join(process.env.VAC_TEST_OUTPUT,'pipe-'));
 const document=movingDocument(24),input={composition:{document,revision:1,content_version:'moving'}};
 const results=[];
 for(const stream of [false,true]){
  const output_dir=join(root,stream?'stream':'disk');
  await renderUnifiedDraw({...input,output_dir,stream,concurrency:stream?2:1});
  const path=join(output_dir,'program.mp4'),media=await probeMedia(path);
  assert.equal(media.video.frames,24);
  const pixels=await runTool('ffmpeg',['-v','error','-i',path,'-pix_fmt','rgb24','-f','framemd5','-']);
  assert.equal(pixels.split('\n').filter(row=>row.startsWith('0,')).length,24);
  results.push({duration:media.duration,pixels});
  assert.ok(!(await readdir(output_dir)).some(name=>name.startsWith('.unified-')));
 }
 assert.deepEqual(results[1],results[0]);
});

test('drawing PNG cache verifies bytes, avoids browser startup and invalidates changed render inputs',async()=>{
 const output_dir=await mkdtemp(join(process.env.VAC_TEST_OUTPUT,'png-cache-'));
 const document={canvas:{fps:{num:24,den:1}},duration_frames:6,sources:[{id:'s',canvas:{fps:{num:12,den:1}}}],
  nodes:[{kind:'source',id:'layer',source_id:'s',from:0,duration:6}]};
 const seeks=[];let opens=0;
 const openHost=async()=>{opens++;return {seek:async({frame})=>{seeks.push(frame);return {png:Buffer.from('png'+frame)};},close:async()=>{}};};
 const prepare=(options={})=>prepareDrawFrameSource({document,output_dir,...options},{openHost});
 const path=frame=>join(output_dir,String(frame).padStart(6,'0')+'.png');
 assert.equal(await prepare(),join(output_dir,'%06d.png'));
 assert.deepEqual(seeks.splice(0),[0,2,4]);
 assert.deepEqual(await readFile(path(1)),await readFile(path(0)));
 const cache=JSON.parse(await readFile(join(output_dir,'.draw-cache.json')));
 assert.equal(Object.keys(cache.frames).length,6);
 assert.deepEqual(cache.frames['000000.png'],{size:4,sha256:createHash('sha256').update('png0').digest('hex')});
 await prepare();
 assert.equal(opens,1);assert.deepEqual(seeks,[]);
 await writeFile(path(2),'bad2');
 await writeFile(path(5),'shorter or longer');
 await prepare();
 assert.deepEqual(seeks.splice(0),[2],'repair frame 5 from the verified previous PNG');
 assert.equal(await readFile(path(2),'utf8'),'png2');
 assert.equal(await readFile(path(5),'utf8'),'png4');
 await prepare({scale:.5});assert.deepEqual(seeks.splice(0),[0,2,4]);
 document.seed=1;
 await prepare({scale:.5,from_frame:2,to_frame:4});assert.deepEqual(seeks.splice(0),[2]);
 assert.deepEqual((await readdir(output_dir)).filter(name=>/^\d{6}\.png$/.test(name)).sort(),['000002.png','000003.png'],
  'stale frames from previous spec_hash must be removed before writing a subrange');
 await prepare({scale:.5});assert.deepEqual(seeks.splice(0),[0,4]);
 await prepare({scale:.5,frame_step:2});assert.deepEqual(seeks.splice(0),[0,2,4]);
 await assert.rejects(prepare({from_frame:4,to_frame:4}),/Invalid drawing frame range/);
 await assert.rejects(prepare({from_frame:6,to_frame:8}),/Invalid drawing frame range/);
 const file=join(output_dir,'image.png');await writeFile(file,'original');
 const asset={resource_id:'picture',path:file,sha256:createHash('sha256').update('original').digest('hex')};
 await prepare({assets:[asset]});seeks.length=0;
 await prepare({assets:[{...asset,binding_sha256:'b'.repeat(64)}]});
 assert.deepEqual(seeks,[0,2,4]);
 await writeFile(file,'modified');
 await assert.rejects(prepare({assets:[{...asset,binding_sha256:'b'.repeat(64)}]}),/Image binding changed/);
});

test('drawing write failures drain queued writes before closing and never publish a partial cache',async()=>{
 const output_dir=await mkdtemp(join(process.env.VAC_TEST_OUTPUT,'png-error-'));
 await mkdir(join(output_dir,'000001.png'));
 let closed=false;
 const openHost=async()=>({seek:async()=>({png:Buffer.from('pixels')}),close:async()=>{
  closed=true;assert.equal((await readdir(output_dir)).some(name=>name.endsWith('.partial')),false);
 }});
 await assert.rejects(prepareDrawFrameSource({output_dir,document:{nodes:[],duration_frames:10}},{openHost}),
  error=>['EPERM','EACCES','EISDIR','ENOTEMPTY','EEXIST'].includes(error.code));
 assert.equal(closed,true);
 assert.equal(existsSync(join(output_dir,'.draw-cache.json')),false);
});

test('unified encoder prefers container frames then packets then decoding and rejects wrong counts',async()=>{
 const output_dir=join(process.env.VAC_TEST_OUTPUT,'draw','counts');
 const document={schema_version:1,canvas:{width:320,height:180,fps:{num:24,den:1}},duration_frames:6,nodes:[],sources:[]};
 const input={composition:{document},output_dir,threads:5};
 for(const [frames,packets,expected] of [[6,null,[]],[null,'6',['-count_packets']],[null,'N/A',['-count_packets','-count_frames']],[5,null,[]],[null,'5',['-count_packets']]]){
  const calls=[],seeks=[];
  const openHost=async()=>({seek:async({frame})=>{seeks.push(frame);return {png:Buffer.from('flat')};},close:async()=>{}});
  const probe=async()=>({video:{width:320,height:180,frames}});
  const run=async(cmd,args)=>{
   if(cmd==='ffmpeg'){
    assert.equal(args[args.indexOf('-threads')+1],String(sequenceEncodeThreads(input.threads)));
    return writeFile(args.at(-1),'encoded');
   }
   assert.equal(cmd,'ffprobe');calls.push(args[2]);
   return JSON.stringify({streams:[{nb_read_packets:packets,nb_read_frames:'6'}]});
  };
  const result=renderUnifiedDraw({...input,format:frames?'mp4':'webm-alpha'},{openHost,run,probe});
  if(frames===5||packets==='5')await assert.rejects(result,/Unified output frame validation failed/);
  else assert.equal((await result).sha256,createHash('sha256').update('encoded').digest('hex'));
  assert.deepEqual(calls,expected);assert.deepEqual(seeks,[0]);
 }
});

test('unified renderer shares preview pixels and exports actual alpha, while pure source scenes keep their native appearance',{timeout:180000},async()=>{
 const {openUnifiedDraw}=await import('../src/unified-draw.mjs');
 const base=join(process.env.VAC_TEST_OUTPUT,'draw','unified-export');await mkdir(base,{recursive:true});
 const document={schema_version:1,canvas:{width:320,height:180,fps:{num:30,den:1}},duration_frames:6,preset:'auto',sources:[{id:'box',engine:'remotion',source:'import React from "react";import {useCurrentFrame} from "remotion";export default function Scene(){return <div style={{position:"absolute",left:20+useCurrentFrame()*10,top:40,width:50,height:50,background:"rgba(0,80,255,.5)"}}/>;}'}],nodes:[{id:'box',kind:'source',source_id:'box',from:0,duration:6}]};
 const c={id:'export',name:'Export',engine:'unified',document,revision:1,content_version:createHash('sha256').update(JSON.stringify(document)).digest('hex')};
 const commands=[],reference=join(base,'single-thread.mp4');
 const mp4=await renderUnifiedDraw({composition:c,output_dir:base},{run:async(cmd,args,opts)=>{
  commands.push(cmd);
  if(cmd==='ffmpeg'){
   const threads=args.indexOf('-threads')+1;
   assert.equal(args[threads],String(sequenceEncodeThreads()));
   // Encode the exact same staged PNGs with the previous thread setting.
   const baseline=[...args];baseline[threads]='1';baseline[baseline.length-1]=reference;
   await runTool(cmd,baseline,opts);
  }
  return runTool(cmd,args,opts);
 }});
 assert.deepEqual(commands,['ffmpeg'],'MP4 probe already reports nb_frames');
 const movie=join(base,'program.mp4');
 assert.equal(mp4.sha256,createHash('sha256').update(await readFile(movie)).digest('hex'));
 const decode=path=>execFileSync('ffmpeg',['-v','error','-i',path,'-f','rawvideo','-pix_fmt','rgb24','pipe:1'],{windowsHide:true,maxBuffer:320*180*3*7});
 const rgb=decode(movie),baseline=decode(reference);
 assert.equal(rgb.length,320*180*3*6);
 assert.equal(baseline.length,rgb.length);
 for(let frame=0;frame<6;frame++){
  const size=320*180*3;
  let difference=0;
  for(let i=frame*size;i<(frame+1)*size;i++)difference+=Math.abs(rgb[i]-baseline[i]);
  assert(difference/size<1,'decoded MP4 frame diverged from single-thread reference: '+frame);
  const blue=x=>rgb[((frame*180+50)*320+x)*3+2];
  assert(blue(30+frame*10)>200&&blue(10+frame*10)<20,'moving box in MP4 frame '+frame);
 }
 const report=await renderUnifiedDraw({composition:c,output_dir:base,format:'webm-alpha'});assert.equal(report.frames,6);assert.equal(report.alpha,'straight');
 const decoded=execFileSync('ffmpeg',['-v','error','-c:v','libvpx-vp9','-i',join(base,'program.webm'),'-frames:v','1','-f','rawvideo','-pix_fmt','rgba','pipe:1'],{windowsHide:true,maxBuffer:320*180*4+1024});
 assert.equal(decoded[(170*320+5)*4+3],0);assert(Math.abs(decoded[(50*320+30)*4+3]-128)<=2);
 const prores=await renderUnifiedDraw({composition:c,output_dir:base,format:'prores4444'});assert.equal(prores.frames,6);assert.equal(prores.alpha,'straight');
 const rgbaProres=execFileSync('ffmpeg',['-v','error','-i',join(base,'program.mov'),'-frames:v','1','-f','rawvideo','-pix_fmt','rgba','pipe:1'],{windowsHide:true,maxBuffer:320*180*4+1024});
 assert.equal(rgbaProres[(170*320+5)*4+3],0);assert(Math.abs(rgbaProres[(50*320+30)*4+3]-128)<=2,'ProRes must preserve actual half-alpha pixels');
 for(const engine of ['hyperframes','remotion']){
  const legacy=composition(engine),d={schema_version:1,canvas:{width:320,height:180,fps:legacy.fps},duration_frames:30,preset:'auto',sources:[{id:'legacy',engine,source:legacy.source}],nodes:[{id:'legacy',kind:'source',source_id:'legacy',from:0,duration:30}]};
  const host=await openUnifiedDraw({document:d,output_dir:join(base,engine)});
  try{const frame=await host.seek({frame:0,request_id:engine,revision:'legacy'});const rgba=execFileSync('ffmpeg',['-v','error','-i','pipe:0','-f','rawvideo','-pix_fmt','rgba','pipe:1'],{input:frame.png,windowsHide:true,maxBuffer:320*180*4+1024});const at=(70*320+10)*4;assert(rgba[at]>220&&rgba[at+1]>90&&rgba[at+2]<30,'native orange scene must survive '+engine+' adapter');await writeFile(join(base,engine+'.png'),frame.png);}finally{await host.close();}
 }
 await writeFile(join(base,'verification.json'),JSON.stringify({report,alpha_clear:decoded[(170*320+5)*4+3],alpha_edge:decoded[(50*320+30)*4+3],prores,prores_alpha:rgbaProres[(50*320+30)*4+3],pure_engines:['hyperframes','remotion']},null,2));
});

test('unified source rejects independent clocks instead of silently accepting non-repeatable frames',async()=>{
 const {validateUnified}=await import('../src/unified-draw.mjs');
 const d={schema_version:1,canvas:{width:320,height:180,fps:{num:30,den:1}},duration_frames:30,preset:'auto',nodes:[],sources:[]};
 for(const expression of ['Date.now()','Math.random()','setTimeout(()=>{},10)','performance.now()']){
  const source={id:'clock',engine:'remotion',source:'import React from "react";export default function Scene(){const value='+expression+';return <div>{String(value)}</div>;}'};
  await assert.rejects(validateUnified({...d,sources:[source]}),/deterministic|clock|Unavailable draw API/);
 }
});

test('common shape masks preserve alpha without starting a source engine',{timeout:60000},async()=>{
 const {openUnifiedDraw}=await import('../src/unified-draw.mjs');
 const d={schema_version:1,canvas:{width:100,height:100,fps:{num:30,den:1}},duration_frames:30,preset:'auto',sources:[],nodes:[{id:'mask',kind:'mask',shape:'ellipse',from:0,duration:30,transform:{x:10,y:10,width:80,height:80}},{id:'fill',kind:'shape',shape:'rect',parent_id:'mask',color:'lime',from:0,duration:30,transform:{x:0,y:0,width:80,height:80}}]};
 const host=await openUnifiedDraw({document:d,output_dir:join(process.env.VAC_TEST_OUTPUT,'draw','mask')});
 try{const frame=await host.seek({frame:0,request_id:'mask'}),data=execFileSync('ffmpeg',['-v','error','-i','pipe:0','-f','rawvideo','-pix_fmt','rgba','pipe:1'],{input:frame.png,windowsHide:true,maxBuffer:41024});assert.equal(data[(12*100+12)*4+3],0);assert.equal(data[(50*100+50)*4+1],255);assert.deepEqual(frame.engines,[]);await writeFile(join(process.env.VAC_TEST_OUTPUT,'draw','mask','frame.png'),frame.png);}finally{await host.close();}
});

test('drawing instances use nested group clocks, rational source rates and half-open ranges',async()=>{
 const {drawFrameContext}=await import('../src/draw-time.mjs');
 const d={canvas:{fps:{num:30,den:1}},sources:[{id:'s',canvas:{fps:{num:24,den:1}}}],nodes:[{id:'g',kind:'group',from:2,duration:6,source_offset:1,speed:{num:2,den:1}},{id:'m',kind:'mask',parent_id:'g',from:3,duration:6,speed:{num:1,den:2}},{id:'v',kind:'source',parent_id:'m',source_id:'s',from:0,duration:6,source_offset:2,speed:{num:3,den:2}}]};
 assert.deepEqual(drawFrameContext(d,'v',4),{active:true,parent_frame:1,frame:3,fps:{num:24,den:1}});
 assert.equal(drawFrameContext(d,'v',1).active,false);assert.equal(drawFrameContext(d,'v',7).active,false);d.nodes[0].hidden=true;assert.equal(drawFrameContext(d,'v',4).active,false);
});
