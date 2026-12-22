import {mergeEffectChanges} from './gainEnvelope';
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Checkbox, Input, Space } from 'antd';
import { useProjectWorkspace } from './projectWorkspace';
import { timelineApi } from './timelineApi';
import type { ProgramPlayer } from './programPlayback';
import { projectApi } from './projectApi';
import { desktopCommand, isDesktop } from './desktop';
import { useEventConnectionStatus } from './useEvents';
import { errorText } from './components/ui';
import { activeTracks, frameLabel, fpsValue, linkedSelection, mediaTime, omitsLinkedPartner, type TimelineOperation, type TimelineClip, type TimelineTrack, type TimelineView, type SequencePreview, type TimelineMarker, type SequenceFrameDiagnostics, type SequencePlayback } from './timelineContracts';

export interface EditorStateContext {
 playback:RefObject<ProgramPlayer|null>; playbackPlan?:SequencePlayback; playbackReady:boolean; playbackMeter:HTMLMediaElement|null; setPlaybackMeter:(media:HTMLMediaElement|null)=>void; setPlaybackReady:(value:boolean)=>void; playbackError:(error:unknown)=>void; playbackAttempt:number;
 active:boolean; projectId:string; sequenceId:string; view?:TimelineView; loading:boolean; error:string; pending:boolean;
 selected:string[]; select:(ids:string[],separate?:boolean)=>void; selectedTrack:string; setSelectedTrack:(id:string)=>void;
 headRef:RefObject<number>; setHead:(frame:number,seek?:boolean)=>void; zoom:number; setZoom:(value:number)=>void; snap:boolean; setSnap:(value:boolean)=>void; tool:'select'|'razor'; setTool:(tool:'select'|'razor')=>void;
 command:(operations:TimelineOperation[],label:string)=>Promise<void>; switchSequence:(id:string)=>void; manageSequence:(action:string,id?:string)=>Promise<void>;
 marker:(kind?:'point'|'in'|'out',source?:boolean)=>void; addResource:(id:string,track?:string,at?:number,mode?:string)=>Promise<void>;
 copy:(cut?:boolean,ids?:string[])=>void; paste:()=>Promise<void>; remove:(ripple?:boolean)=>Promise<void>; split:()=>Promise<void>;
 program:RefObject<HTMLVideoElement|null>; source:RefObject<HTMLVideoElement|null>; play:()=>void; playing:boolean; setPlaying:(value:boolean)=>void;
 preview?:SequencePreview; previewURL?:string; framePreviewURL?:string; framePreviewDiagnostics?:SequenceFrameDiagnostics; framePreviewLoading:boolean; inspectFrame:()=>void; inspectingFrame:boolean; inspectFrameError:boolean; previewLoading:boolean; previewError:string; refreshPreview:()=>void; exportVideo:()=>Promise<void>;
 exportStatus:ExportStatus; dismissExport:()=>void;
}
interface EditorContext extends EditorStateContext { head:number; }
export interface ExportStatus { active:boolean; percent:number; label:string; error:string }
const idleExport:ExportStatus={active:false,percent:0,label:'',error:''};
const StateContext=createContext<EditorStateContext|null>(null);
const HeadContext=createContext<number>(0);
type ClipboardTrack={kind:TimelineTrack['kind'];offset:number;clips:TimelineClip[]};
type SequenceUI={head:number;zoom:number};
export function timelineKeyAllowed(target:EventTarget|null) {return !(target instanceof HTMLElement)||!target.closest('input,textarea,select,[contenteditable=true],[role=combobox],[role=listbox],[role=menu],[role=slider],[role=tab],.ant-modal');}

export function SequenceEditorProvider({active,children}:{active:boolean;children:ReactNode}) {
 const project=useProjectWorkspace(),client=useQueryClient(),{message,modal}=App.useApp();
 const session=project.session,doc=session?.document,projectId=doc?.project.id ?? '';
 const [wantedSequence,setWantedSequence]=useState('');
 const sequenceId=doc?.sequences?.some(s=>s.id===wantedSequence)?wantedSequence:doc?.sequences?.find(s=>s.id===doc.workspace.active_sequence)?.id ?? doc?.sequences?.[0]?.id ?? '';
 const key=['timeline',session?.id,projectId,sequenceId];
 const eventStatus=useEventConnectionStatus();
 const query=useQuery({queryKey:key,queryFn:({signal})=>timelineApi.get(projectId,sequenceId,signal),enabled:!!sequenceId && active,refetchInterval:active?(eventStatus==='connected'?10000:1500):false});
 const view=query.data,sequence=view?.sequence;
 const [selected,setSelected]=useState<string[]>([]),[selectedTrack,setSelectedTrack]=useState('');
 const [localUI,setLocalUI]=useState<{session:string;states:Record<string,SequenceUI>}>({session:'',states:{}}),[snap,setSnap]=useState(true),[tool,setTool]=useState<'select'|'razor'>('select');
 const states=localUI.session===session?.id?localUI.states:{},savedStates=doc?.workspace.sequence_states as Record<string,SequenceUI>|undefined;
 const position=states[sequenceId] ?? savedStates?.[sequenceId] ?? {head:0,zoom:60},head=position.head,zoom=position.zoom;
 const headRef=useRef(head);headRef.current=head;
 const updatePosition=(patch:Partial<SequenceUI>)=>setLocalUI(previous=>{const current=previous.session===session?.id?previous.states:{};return {session:session?.id??'',states:{...current,[sequenceId]:{...(current[sequenceId]??savedStates?.[sequenceId]??{head:0,zoom:60}),...patch}}};});
 const setZoom=(value:number)=>updatePosition({zoom:value});
 const [pending,setPending]=useState(false),[error,setError]=useState(''),[settled,setSettled]=useState({scope:'',version:''}),[exportStatus,setExportStatus]=useState<ExportStatus>(idleExport);
 const exportTimer=useRef<ReturnType<typeof setInterval>|null>(null);
 const stopExportTimer=()=>{if(exportTimer.current){clearInterval(exportTimer.current);exportTimer.current=null;}};
 useEffect(()=>()=>stopExportTimer(),[]);
 const dismissExport=()=>{stopExportTimer();setExportStatus(idleExport);};
 const busy=useRef(false),currentSequence=useRef(sequenceId),clipboard=useRef<ClipboardTrack[]>([]),clipboardRate=useRef(30);
 const playback=useRef<ProgramPlayer|null>(null);
 const [playbackReady,setPlaybackReady]=useState(false),[playing,setPlaying]=useState(false),[playbackMeter,setPlaybackMeter]=useState<HTMLMediaElement|null>(null),[fallbackVersion,setFallbackVersion]=useState(''),[legacyVersion,setLegacyVersion]=useState(''),[playbackAttempt,setPlaybackAttempt]=useState(0);
 const program=useRef<HTMLVideoElement>(null),source=useRef<HTMLVideoElement>(null),focused=useRef(false);
 const stopEditorPlayers=()=>{playback.current?.pause();program.current?.pause();source.current?.pause();setPlaying(false);};
 const headRate=useRef({session:session?.id,id:sequenceId,rate:sequence?fpsValue(sequence.fps):0});
 useEffect(()=>{const rate=sequence?fpsValue(sequence.fps):0,previous=headRate.current;if(previous.session===session?.id&&previous.id===sequenceId&&previous.rate>0&&rate>0&&rate!==previous.rate)updatePosition({head:Math.round(head*rate/previous.rate)});headRate.current={session:session?.id,id:sequenceId,rate};},[session?.id,sequenceId,sequence?.fps.num,sequence?.fps.den]);
 useEffect(()=>{clipboard.current=[];setWantedSequence('');},[session?.id]);
 const [inspectIdentity,setInspectIdentity]=useState('');
 const setHead=(value:number,seek=true)=>{const frame=Math.max(0,Math.round(value));headRef.current=frame;updatePosition({head:frame});if(seek&&sequence){setInspectIdentity('');if(playback.current)playback.current.seek(frame/fpsValue(sequence.fps));else if(program.current)program.current.currentTime=frame/fpsValue(sequence.fps);}};
 useEffect(()=>{
  stopEditorPlayers();setSelected([]);setSelectedTrack('');setError('');currentSequence.current=sequenceId;
  return ()=>{stopEditorPlayers();void client.cancelQueries({queryKey:['timeline',session?.id,projectId,sequenceId]});void client.cancelQueries({queryKey:['sequence-preview',session?.id,projectId,sequenceId]});void client.cancelQueries({queryKey:['sequence-frame',session?.id,projectId,sequenceId]});if(active&&session?.id&&sequenceId)void timelineApi.releaseFrame(projectId,sequenceId,session.id).catch(()=>{});};
 },[session?.id,sequenceId,active]);
 useEffect(()=>{const focus=(event:FocusEvent)=>{const target=event.target;if(target instanceof HTMLElement && !target.closest('.project-menu-bar,[role=menu]')) focused.current=!!target.closest('.unified-editor,.sequence-timeline,.editor-monitor,.timeline-inspector');};document.addEventListener('focusin',focus);return()=>document.removeEventListener('focusin',focus);},[]);
 const scope=JSON.stringify([session?.id,projectId,sequenceId]);
 const version=view?.content_version??'';
 const previewSettled=!!version&&(settled.scope!==scope||settled.version===version);
 useEffect(()=>{
  if(!version)return;
  if(settled.scope!==scope){setSettled({scope,version});return;}
  if(settled.version===version)return;
  const timer=setTimeout(()=>setSettled({scope,version}),350);
  return()=>clearTimeout(timer);
 },[scope,version,settled]);
 const renderedTracks=sequence?activeTracks(sequence):[];
 const nonempty=renderedTracks.some(t=>t.clips.length);
 const previewKey=['sequence-preview',session?.id,projectId,sequenceId,view?.content_version];
 const sourceUnavailable=renderedTracks.some(t=>t.clips.some(c=>!doc?.resources.some(r=>r.id===c.resource_id&&!r.changed&&!r.missing&&!r.removed)));
 const identity=JSON.stringify([session?.id,projectId,sequenceId,view?.content_version]);
 const inspectingFrame=inspectIdentity===identity;
 const inspectFrame=()=>{
  if(inspectingFrame){setInspectIdentity('');return;}
  playback.current?.pause();
  program.current?.pause();
  setPlaying(false);
  setInspectIdentity(identity);
 };
 const end=Math.max(0,...renderedTracks.flatMap(t=>t.clips.map(c=>c.at+c.duration)));
 const targetFrame=Math.min(Math.max(0,end-1),head);
 const [frameTarget,setFrameTarget]=useState({identity:'',frame:0}),[movieAllowed,setMovieAllowed]=useState('');
 useEffect(()=>{const timer=setTimeout(()=>setFrameTarget({identity,frame:targetFrame}),100);return()=>clearTimeout(timer);},[identity,targetFrame]);
 const playbackQuery=useQuery({queryKey:['sequence-playback',session?.id,projectId,sequenceId,view?.content_version],queryFn:({signal})=>timelineApi.playback(projectId,sequenceId,{session:session!.id,expected_revision:view!.sequence.revision,content_version:view!.content_version},signal),enabled:active&&nonempty&&!sourceUnavailable&&previewSettled,retry:1,staleTime:Infinity});
 const rawPlan=active&&!sourceUnavailable&&legacyVersion!==identity&&playbackQuery.data?.content_version===view?.content_version?playbackQuery.data:undefined;
 const playbackPlan=rawPlan&&fallbackVersion===identity?{...rawPlan,mode:'segments' as const}:rawPlan;
 const playbackError=(reason:unknown)=>{if(playbackPlan&&playbackPlan.mode!=='segments'){setFallbackVersion(identity);setPlaybackReady(false);}else{setLegacyVersion(identity);void message.warning('已改用完整视频预览，首次加载可能较慢。');}};
 useEffect(()=>{setPlaybackReady(false);setPlaybackMeter(null);},[identity,playbackPlan?.mode,playbackAttempt]);
 const legacyPreview=playbackQuery.isError||legacyVersion===identity;
 const cachedMovie=client.getQueryData<SequencePreview>(previewKey);
 const frameKey=['sequence-frame',session?.id,projectId,sequenceId,view?.content_version,frameTarget.frame];
 const frameQuery=useQuery({queryKey:frameKey,queryFn:({signal})=>timelineApi.previewFrame(projectId,sequenceId,{session:session!.id,expected_revision:view!.sequence.revision,content_version:view!.content_version,frame:frameTarget.frame},signal),enabled:active&&nonempty&&!sourceUnavailable&&previewSettled&&frameTarget.identity===identity&&(inspectingFrame||(legacyPreview&&!playbackReady&&cachedMovie?.content_version!==view?.content_version)),retry:false,staleTime:Infinity,gcTime:0});
 // Latch once per content version: scrubbing must not cancel/restart the movie.
 // A failed still falls back to the established full-preview path.
 useEffect(()=>{if(frameTarget.identity===identity&&(frameQuery.isSuccess||frameQuery.isError))setMovieAllowed(identity);},[identity,frameTarget.identity,frameQuery.isSuccess,frameQuery.isError]);
 const previewQuery=useQuery({queryKey:previewKey,queryFn:({signal})=>timelineApi.preview(projectId,sequenceId,{session:session!.id,expected_revision:view!.sequence.revision,content_version:view!.content_version},signal),enabled:active&&nonempty&&!sourceUnavailable&&legacyPreview&&previewSettled&&(movieAllowed===identity||cachedMovie?.content_version===view?.content_version),retry:1,staleTime:Infinity});
 const preview=active&&!sourceUnavailable&&previewQuery.data?.content_version===view?.content_version?previewQuery.data:undefined;
 const framePreviewURL=active&&!sourceUnavailable&&frameTarget.identity===identity&&frameQuery.data&&frameQuery.data.content_version===view?.content_version&&frameQuery.data.frame===targetFrame?frameQuery.data.image:undefined;
 const framePreviewLoading=nonempty&&!preview&&(!framePreviewURL||frameQuery.isFetching)&&!frameQuery.isError;
 const select=(ids:string[],separate=false)=>{setSelected(sequence?linkedSelection(sequence,ids,separate):ids);const resource=sequence?.tracks.flatMap(t=>t.clips).find(c=>c.id===ids[0])?.resource_id;if(sequence?.tracks.some(t=>t.kind==='code'&&t.clips.some(c=>ids.includes(c.id))))window.dispatchEvent(new Event('vac:open-properties-dock'));if(resource&&resource!==project.selectedId)void project.selectResource(resource);};
 const command=async(operations:TimelineOperation[],label:string)=>{
  if(!view || !session || busy.current)return;busy.current=true;setPending(true);setError('');const owner=sequenceId;
  try{await project.flushEditors();stopEditorPlayers();const flushed=client.getQueryData<TimelineView>(key)??view;
   const edits=flushed.sequence.revision===view.sequence.revision?operations:operations.map(operation=>{
    if(!operation.effects||operation.clip_ids?.length!==1)return operation;
    const before=view.sequence.tracks.flatMap(t=>t.clips).find(c=>c.id===operation.clip_ids![0]),current=flushed.sequence.tracks.flatMap(t=>t.clips).find(c=>c.id===operation.clip_ids![0]);
    if(!before||!current||before.resource_id!==current.resource_id||before.duration!==current.duration||before.at!==current.at)throw Error('片段已改变，请核对后重试');
    return {...operation,effects:mergeEffectChanges(before.effects,operation.effects,current.effects)};
   });
   const next=await timelineApi.command(projectId,owner,{session:session.id,expected_revision:flushed.sequence.revision,idempotency_key:crypto.randomUUID(),label,operations:edits});if(currentSequence.current===owner){client.setQueryData(key,next);await project.refresh();void client.invalidateQueries({queryKey:['script-workbench']});void client.invalidateQueries({queryKey:['script-view']});void client.invalidateQueries({queryKey:['reference-directory']});}}
  catch(reason){setError(errorText(reason));void query.refetch();throw reason;}
  finally{busy.current=false;setPending(false);}
 };
 const uiStatesRef=useRef({savedStates,states});uiStatesRef.current={savedStates,states};
 const persistUI=()=>project.setWorkspaceState({active_sequence:sequenceId,sequence_states:{...uiStatesRef.current.savedStates,...uiStatesRef.current.states}});
 const persistUIRef=useRef(persistUI);persistUIRef.current=persistUI;
 const persisted=(doc?.workspace.sequence_states as Record<string,{head:number;zoom:number}> | undefined)?.[sequenceId];
 const uiDirty=!!sequenceId&&active&&((persisted?.head??0)!==head||(persisted?.zoom??60)!==zoom);
 useEffect(()=>project.registerEditor('sequence-ui',{dirty:uiDirty,flush:()=>persistUIRef.current()}),[sequenceId,uiDirty,session?.id,active,project.registerEditor]);
 const switchSequence=(id:string)=>{if(id===sequenceId)return;void project.flushEditors().then(async()=>{await persistUIRef.current();stopEditorPlayers();setWantedSequence(id);await project.setWorkspaceState({active_sequence:id,sequence_states:{...uiStatesRef.current.savedStates,...uiStatesRef.current.states}});}).catch(reason=>setError(errorText(reason)));};
 const manageSequence=async(action:string,id?:string)=>{
  if(!session)return;try{await project.flushEditors();const current=await projectApi.workspace();
  const next=await timelineApi.manage(projectId,{session:current.id,expected_revision:current.revision,idempotency_key:crypto.randomUUID(),action,sequence_id:id});
  await project.refresh();if(action!=='delete')setWantedSequence(next.document?.sequences.at(-1)?.id ?? '');
  }catch(reason){setError(errorText(reason));throw reason;}
 };
 const addResource=async(id:string,track?:string,at=headRef.current,mode='overwrite')=>{
  if(!sequence)return;const resource=doc?.resources.find(r=>r.id===id);if(!resource)throw Error('资源不属于当前工程');
  const kind=resource.draw_source?'code':resource.kind==='audio'?'audio':resource.kind==='subtitle'?'subtitle':'video';
  const target=track?sequence.tracks.find(t=>t.id===track):sequence.tracks.find(t=>t.id===selectedTrack&&t.kind===kind&&!t.locked) ?? sequence.tracks.find(t=>t.kind===kind && !t.locked && !t.group_id);
  if((!target&&kind!=='subtitle') || (target&&(target.kind!==kind||target.locked))) {const reason=Error('请选择匹配的未锁定轨道');setError(reason.message);throw reason;}
  await command([{type:'clip.insert',resource_id:id,track_id:target?.id,at,mode}],'拖入资源');
 };
 const marker=(kind:'point'|'in'|'out'='point',isSource=false)=>{
  if(!sequence)return;const currentHead=headRef.current;let notes=`${kind==='in'?'入点':kind==='out'?'出点':'标记'} ${frameLabel(currentHead,sequence.fps)}`,locked=false;
  modal.confirm({title:isSource?'添加素材标记':'添加时间线标记',content:<Space direction="vertical" style={{width:'100%'}}><span>备注就是脚本识别名，可用 {'{@识别名}'} 引用。</span><Input aria-label="标记备注" defaultValue={notes} onChange={event=>{notes=event.target.value;}}/>{!isSource&&<Checkbox onChange={event=>{locked=event.target.checked;}}>锁定绝对时码</Checkbox>}</Space>,onOk:async()=>{
   const selectedClip=sequence.tracks.flatMap(t=>t.clips).find(c=>selected.includes(c.id));const resource=isSource ? doc?.resources.find(r=>r.id===(selectedClip?.resource_id ?? project.resource?.id)):undefined;
   const time=isSource?(source.current&&resource&&source.current.dataset.resourceId===resource.id ? source.current.currentTime : (selectedClip ? selectedClip.source_in.value/selectedClip.source_in.scale + (currentHead-selectedClip.at)/fpsValue(sequence.fps)*selectedClip.speed : 0)):undefined;
   if(isSource && !resource)throw Error('请选择源素材');
   const value:TimelineMarker={id:'',notes,kind,frame:currentHead,locked,...(time!==undefined?{source_time:mediaTime(time)}:{})};
   await command([{type:'marker.add',marker:value,resource_id:resource?.id}],'添加标记');
  }});
 };
 const copy=(cut=false,ids?:string[])=>{
  const chosenIds=ids?.length?ids:selected;
  if(!sequence || !chosenIds.length)return;const chosen=sequence.tracks.flatMap(t=>t.clips).filter(c=>chosenIds.includes(c.id)),start=Math.min(...chosen.map(c=>c.at));
  const first:Partial<Record<TimelineTrack['kind'],number>>={},counts:Partial<Record<TimelineTrack['kind'],number>>={};clipboard.current=[];clipboardRate.current=fpsValue(sequence.fps);
  sequence.tracks.forEach(t=>{const i=counts[t.kind]??0;counts[t.kind]=i+1;const clips=t.clips.filter(c=>chosenIds.includes(c.id));if(!clips.length)return;first[t.kind]??=i;clipboard.current.push({kind:t.kind,offset:i-first[t.kind]!,clips:clips.map(c=>({...structuredClone(c),at:c.at-start}))});});
  if(cut)void command([{type:'clip.delete',clip_ids:chosenIds,mode:'ripple'}],'剪切片段').catch(()=>{});else void message.info('已复制所选片段');
 };
 const paste=async()=>{
  if(!sequence || !clipboard.current.length)return;const operations:TimelineOperation[]=[],links=new Map<string,string>();
  const ratio=fpsValue(sequence.fps)/clipboardRate.current,frame=(v:number)=>Math.round(v*ratio),currentHead=headRef.current;
  for(const row of clipboard.current){const tracks=sequence.tracks.filter(t=>t.kind===row.kind && !t.group_id),target=tracks[row.offset];if(!target)throw Error('请先创建足够的对应轨道，粘贴未执行');operations.push({type:'clip.paste',track_id:target.id,at:currentHead,clips:row.clips.map(c=>{if(c.link_id&&!links.has(c.link_id))links.set(c.link_id,crypto.randomUUID());return {...c,at:frame(c.at),duration:Math.max(1,frame(c.duration)),effects:{...c.effects,fade_in:frame(c.effects.fade_in),fade_out:frame(c.effects.fade_out),transition:frame(c.effects.transition),from_frame:c.effects.from_frame===undefined?undefined:frame(c.effects.from_frame),to_frame:c.effects.to_frame===undefined?undefined:frame(c.effects.to_frame)},link_id:c.link_id?links.get(c.link_id):undefined};})});}
  await command(operations,'粘贴片段');
 };
 const remove=(ripple=true)=>command([{type:'clip.delete',clip_ids:selected,mode:ripple?'ripple':'delete',unlinked:!!sequence&&omitsLinkedPartner(sequence,selected)}],ripple?'波纹删除':'删除留空隙');
 const split=()=>{const currentHead=headRef.current,ids=selected.length?selected:sequence?.tracks.flatMap(t=>t.clips).filter(c=>c.at<currentHead&&c.at+c.duration>currentHead).map(c=>c.id);return command([{type:'clip.split',clip_ids:ids,at:currentHead,unlinked:!!sequence&&!!ids&&omitsLinkedPartner(sequence,ids)}],'分割片段');};
 const play=()=>{setInspectIdentity('');if(playback.current){const next=!playing;playback.current.toggle();setPlaying(next);return;}const media=program.current;if(!media || (!preview&&playbackPlan?.mode!=='cached'))return;if(media.paused){void media.play().then(()=>setPlaying(true)).catch(reason=>{setPlaying(false);setError(errorText(reason));});}else{media.pause();setPlaying(false);}};
 const exportVideo=async()=>{
  try{
   if(!view || !session || exportStatus.active)return;
   await project.flushEditors();
   let path:string|undefined;
   if(isDesktop())path=(await desktopCommand<string[]>('project_dialog',{mode:'save-video',defaultPath:`${sequence?.name ?? '序列'}.mp4` }))[0];
   else path=window.prompt('导出 MP4 的绝对路径') ?? undefined;
   if(!path)return;
   // The export API is one blocking call. Creep the bar while it runs; the program monitor stays put.
   const started=Date.now();
   stopExportTimer();
   setExportStatus({active:true,percent:8,label:'正在导出当前范围…',error:''});
   exportTimer.current=setInterval(()=>{
    const elapsed=(Date.now()-started)/1000;
    const percent=Math.min(92,8+Math.round(84*(1-Math.exp(-elapsed/12))));
    setExportStatus(prev=>prev.active&&!prev.error&&prev.percent<100?{...prev,percent}:prev);
   },400);
   const exported=await timelineApi.export(projectId,sequenceId,{session:session.id,expected_revision:view.sequence.revision,content_version:view.content_version,path});
   stopExportTimer();
   setExportStatus({active:true,percent:100,label:'已导出当前范围',error:''});
   const q=exported.basic_quality;if(q?.status==='failed')void message.warning(`已导出；基础检验发现 ${q.issues.map(i=>`${i.kind==='black'?'黑屏':'静音'} ${i.start.toFixed(1)}–${i.end.toFixed(1)} 秒`).join('、')}`);else if(!q || q.status==='not_checked')void message.warning('已导出；基础检验未完成');else void message.success('已导出；基础检验通过');
   window.setTimeout(()=>setExportStatus(current=>current.percent===100?idleExport:current),1600);
  }catch(reason){
   stopExportTimer();
   const text=errorText(reason);
   setExportStatus({active:true,percent:0,label:'导出失败',error:text});
   setError(text);
   throw reason;
  }
 };
 const shortcutActions=useRef({command,copy,paste,split,setTool,marker,play,setHead,remove});
 shortcutActions.current={command,copy,paste,split,setTool,marker,play,setHead,remove};
 useEffect(()=>{
  if(!active)return;
  const dispatch=(commandName:string)=>{const current=shortcutActions.current;const actions:Record<string,()=>unknown>={undo:()=>current.command([{type:'history.undo'}],'撤销'),redo:()=>current.command([{type:'history.redo'}],'重做'),copy:()=>current.copy(),cut:()=>current.copy(true),paste:()=>current.paste()};const result=actions[commandName]?.();if(result instanceof Promise)void result.catch(()=>{});};
  const onMenu=(event:Event)=>{if(event.defaultPrevented||!focused.current)return;event.preventDefault();dispatch((event as CustomEvent<string>).detail);};
  const onKey=(event:KeyboardEvent)=>{
   if(event.defaultPrevented || event.isComposing || !timelineKeyAllowed(event.target) || !focused.current || [...document.querySelectorAll<HTMLElement>('.ant-modal-wrap,.script-completion')].some(el=>el.getClientRects().length>0))return;
   const key=event.key.toLowerCase(),ctrl=event.ctrlKey||event.metaKey,current=shortcutActions.current;let action:(()=>unknown)|undefined;
   if(!ctrl&&[' ','arrowleft','arrowright'].includes(key)&&event.target instanceof HTMLElement&&event.target.closest('button,a[href]'))return;
   if(ctrl){if(key==='k')action=current.split;else if(['c','v','x','z','y'].includes(key))action=()=>dispatch(key==='c'?'copy':key==='v'?'paste':key==='x'?'cut':key==='y'||event.shiftKey?'redo':'undo');}
   else if(key==='v')action=()=>current.setTool('select');else if(key==='c')action=()=>current.setTool('razor');else if(key==='m')action=()=>current.marker();else if(key==='i'||key==='o')action=()=>current.marker(key==='i'?'in':'out');else if(key===' ')action=current.play;else if(key==='arrowleft'||key==='arrowright')action=()=>current.setHead(headRef.current+(key==='arrowright'?1:-1));else if(key==='delete'||key==='backspace')action=()=>current.remove(!event.shiftKey);
   if(action){event.preventDefault();const result=action();if(result instanceof Promise)void result.catch(()=>{});}
  };
  window.addEventListener('keydown',onKey);window.addEventListener('vac:edit-command',onMenu);return()=>{window.removeEventListener('keydown',onKey);window.removeEventListener('vac:edit-command',onMenu);};
 },[active]);
 const stateValue:EditorStateContext=useMemo(()=>({playback,playbackPlan,playbackReady,playbackMeter,setPlaybackMeter,setPlaybackReady,playbackError,playbackAttempt,active,projectId,sequenceId,view,loading:query.isPending,error:error || (query.error?errorText(query.error):''),pending,selected,select,selectedTrack,setSelectedTrack,headRef,setHead,zoom,setZoom,snap,setSnap,tool,setTool,command,switchSequence,manageSequence,marker,addResource,copy,paste,remove,split,program,source,play,playing,setPlaying,preview,framePreviewURL,framePreviewDiagnostics:framePreviewURL?frameQuery.data?.diagnostics:undefined,framePreviewLoading,inspectFrame,inspectingFrame,inspectFrameError:inspectingFrame&&frameQuery.isError,previewURL:playbackPlan?.mode==='cached'?timelineApi.previewURL(projectId,sequenceId,playbackPlan.content_version):preview?timelineApi.previewURL(projectId,sequenceId,preview.content_version):undefined,previewLoading:nonempty&&!sourceUnavailable&&(playbackPlan?!playbackReady:!preview&&!previewQuery.isError),previewError:sourceUnavailable?'源素材缺失或发生变化，请在资源管理重新定位或确认后更新预览。':previewQuery.error?errorText(previewQuery.error):'',refreshPreview:()=>{setError('');setLegacyVersion('');setFallbackVersion('');setPlaybackAttempt(value=>value+1);void playbackQuery.refetch();void client.invalidateQueries({queryKey:previewKey});void client.invalidateQueries({queryKey:['sequence-frame',session?.id,projectId,sequenceId,view?.content_version]});},exportVideo,exportStatus,dismissExport}),[playbackPlan,playbackReady,playing,playbackMeter,playbackAttempt,active,projectId,sequenceId,view,query.isPending,query.error,error,pending,selected,selectedTrack,zoom,snap,tool,preview,framePreviewURL,frameQuery.data?.diagnostics,framePreviewLoading,inspectingFrame,frameQuery.isError,identity,previewQuery.isError,previewQuery.error,previewSettled,sourceUnavailable,project,exportStatus]);
 return <StateContext.Provider value={stateValue}><HeadContext.Provider value={head}>{children}</HeadContext.Provider></StateContext.Provider>;
}
export function useSequenceEditorState(){const context=useContext(StateContext);if(!context)throw Error('序列编辑器尚未初始化');return context;}
export function useSequenceHead(){return useContext(HeadContext);}
export function useSequenceEditor():EditorContext{const state=useSequenceEditorState(),head=useSequenceHead();return useMemo(()=>({...state,head}),[state,head]);}
