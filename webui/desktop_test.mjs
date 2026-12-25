import test from 'node:test';
import assert from 'node:assert/strict';
import { setApiBase, apiURL } from './src/runtimeUrl.ts';
import { previewFileURL } from './src/previewContracts.ts';
import { variantFileURL, variantZIPURL } from './src/deliveryVariantContracts.ts';
import { createWorkflowPreview } from './src/previewContext.ts';
import { currentMcpURL, mcpConnectionConfig, mcpInstallCommand } from './src/mcpConnection.ts';
import * as presence from './src/externalAgentStatus.ts';
import { EXPORT_SECTIONS, parseWorkspaceHash } from './src/navigation.ts';
import { playbackClipAt, playbackSourceTime, setSegmentWindow, segmentedProgramPlayer, directProgramPlayer } from './src/programPlayback.ts';

for(const earlyMetadata of [false,true])test(`cold segment restoration seeks when media ranges lag append (${earlyMetadata?'early':'late'} metadata)`,async t=>{
 const globals=['window','document','MediaSource','requestAnimationFrame','cancelAnimationFrame'];
 const saved=new Map(globals.map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
 const createURL=URL.createObjectURL,revokeURL=URL.revokeObjectURL;let player;
 t.after(()=>{player?.close();for(const [key,descriptor] of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}URL.createObjectURL=createURL;URL.revokeObjectURL=revokeURL;});
 const ranges=()=>({length:1,start:()=>2,end:()=>3.98802});
 class Video extends EventTarget{
  readyState=0;paused=true;buffered={length:0};time=0;
  get currentTime(){return this.time;}set currentTime(value){this.time=value;queueMicrotask(()=>{if(this.buffered.length){this.readyState=2;this.dispatchEvent(new Event('seeked'));}});}
  pause(){this.paused=true;}play(){this.paused=false;return Promise.resolve();}setAttribute(){}removeAttribute(){}load(){}remove(){}
 }
 const video=new Video();
 class Buffer extends EventTarget{
  buffered={length:0};
  appendBuffer(){queueMicrotask(()=>{this.buffered=ranges();if(earlyMetadata){video.readyState=1;video.dispatchEvent(new Event('loadedmetadata'));}this.dispatchEvent(new Event('updateend'));setTimeout(()=>{video.buffered=ranges();video.readyState=1;if(!earlyMetadata)video.dispatchEvent(new Event('loadedmetadata'));if(video.currentTime>0){video.readyState=2;video.dispatchEvent(new Event('seeked'));}},0);});}
 }
 class Source extends EventTarget{
  static isTypeSupported(){return true;}readyState='closed';
  constructor(){super();queueMicrotask(()=>{this.readyState='open';this.dispatchEvent(new Event('sourceopen'));});}
  addSourceBuffer(){return new Buffer();}endOfStream(){this.readyState='ended';}
 }
 Object.assign(globalThis,{window:{MediaSource:Source},MediaSource:Source,document:{createElement:()=>video},requestAnimationFrame:()=>1,cancelAnimationFrame:()=>{}});
 URL.createObjectURL=()=> 'blob:cold-segment';URL.revokeObjectURL=()=>{};
 const readiness=[],errors=[],requests=[];
 let warmed;
 const preheated=new Promise(resolve=>{warmed=resolve;});
 player=segmentedProgramPlayer({append(){},dataset:{}},{frames:240,fps:{num:30,den:1},segment_frames:60},async frame=>{
  requests.push({frame,ready:readiness.at(-1)});
  if(frame===120)warmed();
  return {report:{start_frame:frame,frames:60},bytes:new ArrayBuffer(0)};
 },{media(){},frame(){},ready:value=>readiness.push(value),error:error=>errors.push(error)},119/30);
 let timeout;
 try{await Promise.race([preheated,new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error('next segment was not preheated')),2000);})]);}
 finally{clearTimeout(timeout);}
 assert.deepEqual(errors,[]);
 assert.equal(video.currentTime,119/30,'restored playhead must seek into the buffered segment');
 assert.deepEqual(requests,[{frame:60,ready:false},{frame:120,ready:true}],'warm the next segment only after the restored segment is playable');
});

test('segment append windows can advance to the preceding end and seek backwards',()=>{
 let start=0,end=2,offset=0;
 const buffer={get timestampOffset(){return offset;},set timestampOffset(v){offset=v;},get appendWindowStart(){return start;},set appendWindowStart(v){assert(v<end);start=v;},get appendWindowEnd(){return end;},set appendWindowEnd(v){assert(v>start);end=v;}};
 setSegmentWindow(buffer,2,4);assert.equal(start,2);assert.equal(end,4);assert.equal(offset,2);
 setSegmentWindow(buffer,0,2);assert.equal(start,0);assert.equal(end,2);
});

test('direct playback uses half-open timeline cuts and exact source offsets',()=>{
 const clips=[{id:'a',resource_id:'a',at:0,duration:1748,source_in:0},{id:'b',resource_id:'a',at:1748,duration:52,source_in:1748/30},{id:'c',resource_id:'b',at:1800,duration:1800,source_in:0}];
 assert.equal(playbackClipAt(clips,1747)?.id,'a');assert.equal(playbackClipAt(clips,1748)?.id,'b');assert.equal(playbackClipAt(clips,1800)?.id,'c');assert.equal(playbackClipAt(clips,3600),undefined);
 assert(Math.abs(playbackSourceTime(clips[1],59,30)-59)<1e-9);assert.equal(playbackSourceTime(clips[2],61,30),1);
});

test('direct video falls back to its original at the same source time when the proxy fails',{timeout:3000},async t=>{
 const saved=new Map(['document','requestAnimationFrame','cancelAnimationFrame'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
 let player;
 t.after(()=>{
  player?.close();
  for(const [key,descriptor] of saved){
   if(descriptor)Object.defineProperty(globalThis,key,descriptor);
   else delete globalThis[key];
  }
 });
 const loaded=[];
 class Media extends EventTarget{
  currentTime=0;readyState=0;seeking=false;paused=true;error=null;
  constructor(kind){super();this.kind=kind;}
  load(){
   this.error=null;
   this.readyState=0;
   if(!this.src)return;
   loaded.push([this.kind,this.src]);
   queueMicrotask(()=>{
    if(this.src==='/proxy'){this.error={message:'bad proxy'};this.dispatchEvent(new Event('error'));return;}
    this.readyState=2;
    this.dispatchEvent(new Event('loadedmetadata'));
    this.dispatchEvent(new Event('loadeddata'));
   });
  }
  pause(){this.paused=true;}setAttribute(){}removeAttribute(){this.src='';}remove(){}
 }
 Object.assign(globalThis,{document:{createElement:kind=>new Media(kind)},requestAnimationFrame:()=>1,cancelAnimationFrame:()=>{}});
 let clock,resolveReady,rejectReady;
 const ready=new Promise((resolve,reject)=>{resolveReady=resolve;rejectReady=reject;});
 const video={id:'v',resource_id:'video',at:0,duration:60,source_in:4};
 const audio={id:'a',resource_id:'audio',at:0,duration:60,source_in:2};
 player=directProgramPlayer({append(){},dataset:{}},{frames:60,fps:{num:30,den:1},video:[video],audio:[audio]},
  id=>'/'+id,{media:(image,sound)=>{if(image&&sound)clock=[image.currentTime,sound.currentTime];},frame(){},ready:value=>{if(value)resolveReady();},error:rejectReady},.5,
  {url:()=>'/proxy',warm(){}});
 await ready;
 assert.deepEqual(loaded,[['video','/proxy'],['audio','/audio'],['video','/video']]);
 assert.deepEqual(clock,[4.5,2.5]);
});

test('retired acceptance page resolves to the editing workspace',()=>{
  assert.equal(EXPORT_SECTIONS.some(section=>section.id==='acceptance'),false);
  assert.equal(parseWorkspaceHash('#/export/acceptance').workspace,'editing');
});

test('external Agent state never treats backend readiness or stale data as a live Agent', () => {
  assert.equal(typeof presence.externalAgentSummary, 'function');
  assert.equal(presence.externalAgentSummary(undefined, false).label, '正在读取 Agent 状态');
  assert.equal(presence.externalAgentSummary({ agents: [] }, false).label, '尚无 Agent 活动');
  assert.equal(presence.externalAgentSummary({ agents: [{ state: 'busy' }] }, false).label, '1 个 Agent 正在调用工具');
  assert.equal(presence.externalAgentSummary({ agents: [{ state: 'connected' }, { state: 'stale' }] }, false).label, '1 个 Agent 最近有活动');
  assert.equal(presence.externalAgentSummary({ agents: [{ state: 'stale' }] }, false).label, 'Agent 连接待确认');
  assert.equal(presence.externalAgentSummary({ agents: [{ state: 'disconnected' }] }, false).label, 'Agent 已断开');
  assert.equal(presence.externalAgentSummary({ agents: [{ state: 'busy' }] }, true).label, 'Agent 状态读取失败');
  const workersOnly = {
    agents: [
      { agent_id: 'w1', name: 'recognizer', transport: 'worker_mcp', kind: 'internal_worker', state: 'connected' },
      { agent_id: 'w2', name: 'narrator', transport: 'worker_mcp', kind: 'internal_worker', state: 'connected' },
      { agent_id: 'w3', name: 'exporter', transport: 'worker_mcp', state: 'connected' }
    ]
  };
  assert.equal(presence.externalAgentSummary(workersOnly, false).label, '尚无 Agent 活动');
  assert.equal(presence.internalWorkerSummary(workersOnly, false).label, '3 个内部 Worker 最近有活动');
  const mixed = {
    agents: [
      { agent_id: 'ext1', name: 'Codex', transport: 'desktop_mcp', kind: 'external_agent', state: 'connected' },
      { agent_id: 'w1', name: 'recognizer', transport: 'worker_mcp', kind: 'internal_worker', state: 'busy' },
      { agent_id: 'w2', name: 'exporter', transport: 'worker_mcp', kind: 'internal_worker', state: 'busy' }
    ]
  };
  assert.equal(presence.externalAgentSummary(mixed, false).label, '1 个 Agent 最近有活动');
  assert.equal(presence.internalWorkerSummary(mixed, false).label, '2 个内部 Worker 处理中');
  const partitioned = presence.partitionObservedAgents(mixed.agents);
  assert.deepEqual(partitioned.external.map(a => a.agent_id), ['ext1']);
  assert.deepEqual(partitioned.workers.map(a => a.agent_id), ['w1', 'w2']);
});

test('MCP install command follows the ready endpoint and rejects unavailable or unsafe URLs', () => {
  const ready = { status: 'ready', mcp_url: 'http://127.0.0.1:43210/mcp' };
  assert.equal(mcpInstallCommand(ready), 'codex mcp add vac --url http://127.0.0.1:43210/mcp');
  assert.equal(mcpInstallCommand({ ...ready, mcp_url: 'http://127.0.0.1:54321/mcp' }), 'codex mcp add vac --url http://127.0.0.1:54321/mcp');
  for (const runtime of [undefined, { ...ready, status: 'stopped' }, { ...ready, mcp_url: 'http://evil.test/mcp' }, { ...ready, mcp_url: 'http://127.0.0.1:43210/mcp?x=$(bad)' }]) assert.equal(mcpInstallCommand(runtime), '');
});

test('MCP configuration uses the current ready desktop endpoint without credentials', () => {
  const ready = { status: 'ready', mcp_url: 'http://127.0.0.1:43210/mcp' };
  assert.equal(JSON.parse(mcpConnectionConfig(ready, 'json')).mcpServers.vac.url, ready.mcp_url);
  assert.equal(mcpConnectionConfig(ready, 'codex'), '[mcp_servers.vac]\nurl = "http://127.0.0.1:43210/mcp"\n');
  const restarted = { ...ready, mcp_url: 'http://127.0.0.1:54321/mcp' };
  assert.match(mcpConnectionConfig(restarted, 'codex'), /54321/);
  assert.doesNotMatch(mcpConnectionConfig(restarted, 'json'), /43210|token|Authorization/i);
  for (const status of ['starting', 'stopping', 'stopped', 'fault']) assert.equal(mcpConnectionConfig({ ...ready, status }, 'json'), '');
  for (const mcp_url of ['http://remote.example:8787/mcp', 'http://user:pass@127.0.0.1:8787/mcp', 'http://127.0.0.1:8787/api', 'http://127.0.0.1:8787/mcp?token=secret', 'https://127.0.0.1:8787/mcp']) assert.equal(currentMcpURL({ ...ready, mcp_url }), '');
});

test('desktop URLs use one validated dynamic loopback base and preserve escaping', () => {
  try {
    setApiBase('http://127.0.0.1:43210');
    assert.equal(apiURL('/api/events'),'http://127.0.0.1:43210/api/events');
    assert.equal(previewFileURL('p/1','mp4',true),'http://127.0.0.1:43210/api/previews/p%2F1/files/mp4?download=1');
    assert.equal(variantFileURL('v 1','audio'),'http://127.0.0.1:43210/api/delivery-variants/v%201/files/audio');
    assert.equal(variantZIPURL('v'),'http://127.0.0.1:43210/api/delivery-variants/v/delivery.zip');
    for (const value of ['http://evil.test:1234','https://127.0.0.1:1234','http://127.0.0.1:1234/path','http://user@127.0.0.1:1234']) assert.throws(()=>setApiBase(value));
    assert.throws(()=>apiURL('https://evil.test'));
  } finally { setApiBase(''); }
  assert.equal(apiURL('/api/assets'),'/api/assets');
});
