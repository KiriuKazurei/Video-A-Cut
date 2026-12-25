import {codeAudioTracks} from './code-audio.mjs';
import {parameterValue,parameterExpression} from './code-parameters.mjs';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { runTool, probeMedia } from './media.mjs';
import { normalizeSequenceEncode, sequenceEncodeThreads, sequenceEncodeTimeoutMs, sequenceFilterThreads, sequenceVideoCodecArgs, srtDocument } from './sequence-encode.mjs';
import { inspectBasicQuality, sequenceExpectations } from './basic-quality.mjs';
import { installedFonts, resolveFonts } from './fonts.mjs';
import { assText, assTime } from '../adapters/ass.mjs';

const seconds = time => time.value / time.scale;
const n = value => { if (!Number.isFinite(value)) throw Error('无效时间或效果参数'); return String(Number(value.toFixed(9))); };

/** Build an ffmpeg volume expression for clip-local keyframes (t in seconds of the trimmed clip).
 *  Returns null when keyframes are absent so callers keep the constant gain_db path. */
export function gainEnvelopeExpression(effects, durationSeconds) {
  const keys=[...(effects?.gain_keyframes||[])].filter(k=>Number.isFinite(k?.t)&&Number.isFinite(k?.db))
    .map(k=>({t:Math.min(1,Math.max(0,k.t)),db:k.db})).sort((a,b)=>a.t-b.t);
  if(!keys.length||!(durationSeconds>0)) return null;
  // Piecewise linear dB envelope in clip-local seconds (after asetpts).
  const esc=v=>n(v);
  let expr=esc(keys[keys.length-1].db);
  for(let i=keys.length-2;i>=0;i--){
    const a=keys[i],b=keys[i+1], ta=a.t*durationSeconds, tb=b.t*durationSeconds, d=Math.max(1e-12,tb-ta);
    const seg=`${esc(a.db)}+(${esc(b.db)}-(${esc(a.db)}))*(t-${esc(ta)})/${esc(d)}`;
    expr=`if(lt(t\\,${esc(ta)})\\,${esc(a.db)}\\,if(lt(t\\,${esc(tb)})\\,${seg}\\,${expr}))`;
  }
  return expr;
}

export function audioGainFilters(track, effects, durationSeconds, from, to) {
  const trackGain=`volume=${n(track.gain_db||0)}dB`;
  const env=gainEnvelopeExpression(effects, durationSeconds);
  if(!env) return `${trackGain},volume=${n(effects.gain_db||0)}dB:enable='gte(t,${n(from)})*lt(t,${n(to)})'`;
  // Expression returns dB; convert to linear multiplier inside the effect scope.
  return `${trackGain},volume='if(gte(t\\,${n(from)})*lt(t\\,${n(to)})\\,pow(10\\,(${env})/20)\\,1)':eval=frame`;
}

const filterPath = path => path.replaceAll('\\', '/').replaceAll(':', '\\:').replaceAll("'", "'\\''");
export async function sequenceFileHash(path) { const hash = createHash('sha256'); for await (const bytes of createReadStream(path)) hash.update(bytes); return hash.digest('hex'); }

const sourceHashes = new Map();
// Keep full file IDs and sub-millisecond timestamps, including on NTFS.
const sourceStat = path => stat(path,{bigint:true});
const settled = (info, now) => {
 const cutoff=BigInt(now-100)*1_000_000n;
 return info.mtimeNs<=cutoff && info.ctimeNs<=cutoff;
};
const sameFile = (a,b) => a.size===b.size && a.mtimeNs===b.mtimeNs && a.ctimeNs===b.ctimeNs && a.dev===b.dev && a.ino===b.ino;

async function checkSources(resources, hashFile) {
 const snapshots = new Map();
 for (const r of resources) {
  if (r.draw_document) continue;
  const {path} = r;
  if (!snapshots.has(path)) {
   const before = await sourceStat(path), cached = sourceHashes.get(path);
   const stable = settled(before, Date.now());
   const hit = stable && cached && sameFile(before,cached.before);
   sourceHashes.delete(path);
   const sha256 = hit ? cached.sha256 : await hashFile(path);
   if (!hit && !sameFile(before,await sourceStat(path))) throw Error(`源素材发生变化：${r.name}`);
   const snapshot = {before,sha256,name:r.name};
   snapshots.set(path,snapshot);
   if (stable) {
    sourceHashes.set(path,snapshot);
    if (sourceHashes.size>256) sourceHashes.delete(sourceHashes.keys().next().value);
   }
  }
  // Aliases can carry different expected fingerprints even for the same path.
  if (snapshots.get(path).sha256!==r.sha256) {
   sourceHashes.delete(path);
   throw Error(`源素材发生变化：${r.name}`);
  }
 }
 return snapshots;
}

async function recheckSources(snapshots,encodeStartedMs,hashFile) {
 for (const [path,{before,sha256,name}] of snapshots) {
  try {
   const after = await sourceStat(path);
   if (sameFile(before,after) && settled(before,encodeStartedMs)) continue;
   sourceHashes.delete(path);
   if (await hashFile(path)===sha256 && sameFile(after,await sourceStat(path))) continue;
  } catch (cause) {
   sourceHashes.delete(path);
   throw Error(`渲染期间源素材发生变化：${name}`,{cause});
  }
  throw Error(`渲染期间源素材发生变化：${name}`);
 }
}

export function selectedTracks(sequence) {
 const group = sequence.scope_group;
 const tracks = sequence.tracks.filter(t => !group || (group === 'original' ? !t.group_id : t.group_id === group));
 const solo = new Set(tracks.filter(t => t.solo).map(t => t.kind));
 return tracks.filter(t => (!t.hidden || t.kind==='code'&&!t.muted) && !(t.kind === 'audio' && t.muted) && (!solo.has(t.kind) || t.solo));
}
export function visualNeighbors(tracks,track){return tracks.filter(t=>t.id===track.id||track.visual_group&&track.visual_group===t.visual_group).flatMap(t=>t.clips).sort((a,b)=>a.at-b.at);}
function transitionContext(neighbors,clip) {
 const i=neighbors.findIndex(c=>c.id===clip.id),next=neighbors[i+1];
 return {previous:neighbors[i-1],tailFrames:next?.at===clip.at+clip.duration ? next.effects.transition||0 : 0};
}

// Keep the image2 sequence on its original source clock, including dissolve handles.
export function drawSourceFrameRange(sequence,resource,window,step=1) {
 return drawSourceUsage(sequence,resource,window,step)?.range??null;
}
function drawSourceUsage(sequence,resource,window,step) {
 const chosen=selectedTracks(sequence),fps=sequence.fps.num/sequence.fps.den;
 const doc=resource.draw_document,sourceFPS=doc.canvas.fps.num/doc.canvas.fps.den;
 let minStart=Infinity,maxEnd=-Infinity,visibleClipCount=0;
 for (const track of chosen) {
  if (track.kind!=='video' && !(track.kind==='code' && !track.hidden)) continue;
  const neighbors=visualNeighbors(chosen,track);
  for (const clip of track.clips) {
   if (clip.resource_id!==resource.id) continue;
   const {tailFrames}=transitionContext(neighbors,clip);
   const start=window?Math.max(0,window.start-clip.at):0;
   const end=Math.min(clip.duration+tailFrames,window?window.end-clip.at:Infinity);
   if (end<=start) continue;
   visibleClipCount++;
   minStart=Math.min(minStart,seconds(clip.source_in)+start/fps*clip.speed);
   maxEnd=Math.max(maxEnd,seconds(clip.source_in)+end/fps*clip.speed);
  }
 }
 if (minStart===Infinity) return null;
 if (!Number.isSafeInteger(doc.duration_frames)||doc.duration_frames<1) throw Error('绘制源帧数无效');
 let from=Math.max(0,Math.min(doc.duration_frames-1,Math.floor(minStart*sourceFPS)));
 let to=Math.min(doc.duration_frames,Math.ceil(maxEnd*sourceFPS)+step+1);
 from=Math.floor(from/step)*step;
 if (to<=from) to=Math.min(doc.duration_frames,from+step);
 let streamTo=Math.min(doc.duration_frames,Math.ceil(maxEnd*sourceFPS)+1);
 if (streamTo<=from) streamTo=Math.min(doc.duration_frames,from+1);
 return {range:{from,to},streamTo,visibleClipCount};
}
const tempo = speed => { const filters = []; while (speed > 2) { filters.push('atempo=2'); speed /= 2; } while (speed < .5) { filters.push('atempo=0.5'); speed *= 2; } filters.push(`atempo=${n(speed)}`); return filters.join(','); };

// The same immutable graph is used for the program monitor and final export.
// Inputs contain only current-project resources resolved by Go.
export function sequenceGraph(sequence, resources, {frame,window}={}) {
 const still=frame!==undefined;
 const fps = sequence.fps.num / sequence.fps.den, rate = `${sequence.fps.num}/${sequence.fps.den}`;
 if (!(fps > 0 && fps <= 240) || !(sequence.width > 0 && sequence.height > 0)) throw Error('序列参数无效');
 const chosen=selectedTracks(sequence);const tracks=[...chosen,...(still?[]:codeAudioTracks(sequence,resources,chosen))], clips=tracks.flatMap(t=>t.clips);
 const frames = Math.max(0, ...clips.map(c => c.at + c.duration));
 if (frames < 1) throw Error('当前轨道范围没有可渲染内容');
 if(still&&(!Number.isSafeInteger(frame)||frame<0||frame>=frames))throw Error('预览帧超出序列范围');
 const duration = frames / fps, args = [], filters = [], cues = [], audio = [], frameLayers=[];
 if(window&&(!Number.isSafeInteger(window.start)||!Number.isSafeInteger(window.end)||window.start<0||window.end>frames||window.end<=window.start))throw Error('预览分段范围无效');
 let canvas = 'base', inputIndex = 0, layer = 0, pipedInputs = 0;
 filters.push(`color=c=black:s=${sequence.width}x${sequence.height}:r=${rate}:d=${n(duration)},format=rgba[base]`);
 if(window)filters[0]=`color=c=black:s=${sequence.width}x${sequence.height}:r=${rate}:d=${n((window.end-window.start)/fps)},format=rgba,setpts=PTS+${window.start}[base]`;
 if(still){filters[0]=`color=c=black:s=${sequence.width}x${sequence.height}:r=${rate}:d=${n(1/fps)},format=rgba,setpts=PTS+${frame}[base]`;}
 for (const track of tracks) {
  if(still&&track.kind==='audio'||track.kind==='code'&&track.hidden)continue;
  const ordered = [...track.clips].sort((a,b) => a.at - b.at),neighbors=visualNeighbors(track.kind==='audio'?tracks:chosen,track);
  for (let ci = 0; ci < ordered.length; ci++) {
   const clip = ordered[ci], resource = resources.find(r => r.id === clip.resource_id);
   const {previous,tailFrames}=transitionContext(neighbors,clip);
   if(still&&(frame<clip.at||frame>=clip.at+clip.duration+tailFrames))continue;
   if(window&&(clip.at>=window.end||clip.at+clip.duration+tailFrames<=window.start))continue;
   const pipe=resource?.draw_document&&resource.draw_stream===true&&resource.path==='pipe:0';
   if (pipe && ++pipedInputs > 1) throw Error('同一序列最多只能流式传入一个绘制源');
   if (!resource || (!pipe&&!isAbsolute(resource.path)) || /^[a-z]+:\/\//i.test(resource.path)) throw Error('片段资源缺失或不属于当前工程');
   if (!(clip.duration > 0 && clip.speed > 0) || clip.at < 0) throw Error('片段时间无效');
   const e = clip.effects, len = clip.duration / fps, at = clip.at / fps;
   if(track.kind==='video'||track.kind==='code')for(const cue of e.subtitles??[]){if(cue.frame<0||cue.duration<1||cue.frame+cue.duration>clip.duration)throw Error('字幕时间超出片段');if(still&&(frame<clip.at+cue.frame||frame>=clip.at+cue.frame+cue.duration))continue;cues.push({start:at+cue.frame/fps,end:at+(cue.frame+cue.duration)/fps,text:cue.text,font:cue.font,size:cue.size_px||36});}
   if (track.kind === 'subtitle') { cues.push({start: at,end: at + len,text: clip.text,font: clip.font,size: clip.font_size || 36}); continue; }
   const available = resource.metadata?.streams ?? [];
   if (resource.kind !== 'image' && !available.some(s => s.index === clip.stream_index && s.codec_type === (track.kind==='code'?'video':track.kind))) throw Error(`源流 ${clip.stream_index} 不属于 ${track.kind}`);
   const transition = e.transition / fps;
   if (transition && (!previous || previous.at + previous.duration !== clip.at)) throw Error('交叉溶解需要前一个相邻片段');
   const tail = tailFrames / fps;
   if (tail && resource.kind !== 'image' && seconds(clip.source_out) + tail * clip.speed > Number(resource.metadata.duration) + 1e-6) throw Error('交叉溶解的前片段没有足够的源尾部，请缩短源出点');
   const seek=window&&(track.kind==='video'||track.kind==='code')&&resource.kind!=='image'&&!resource.draw_document?seconds(clip.source_in)+Math.max(0,window.start-clip.at)/fps*clip.speed:0;
   if (resource.draw_document) {
    const rate=resource.draw_document.canvas.fps.num/resource.draw_document.canvas.fps.den;
    const start=resource.draw_start_frame||0,step=resource.draw_frame_step||1;
    args.push('-itsoffset',n(start/rate),'-framerate',String(rate/step));
    if(pipe)args.push('-f','image2pipe','-vcodec','png');
    else args.push('-start_number',String(start/step));
   }
   else if (resource.kind === 'image') args.push('-loop','1','-framerate',rate);
   else if(still)args.push('-ss',n(seconds(clip.source_in)+(frame-clip.at)/fps*clip.speed));
   else if(seek)args.push('-ss',n(seek));
   args.push('-i',resource.path); const source = `${inputIndex++}:${clip.stream_index}`;
   if (track.kind === 'audio') {
    const label = `audio${audio.length}`;
    let chain = `[${source}]atrim=start=${n(seconds(clip.source_in))}:end=${n(seconds(clip.source_out) + tail * clip.speed)},asetpts=PTS-STARTPTS,aresample=${sequence.sample_rate},${tempo(clip.speed)},atrim=duration=${n(len+tail)}`;
    const from = (e.from_frame ?? 0) / fps, to = (e.to_frame ?? clip.duration) / fps;
    chain += ','+audioGainFilters(track, e, len, from, to);
    if (e.fade_in) chain += `,afade=t=in:st=${n(from)}:d=${n(Math.min(e.fade_in / fps,to-from))}:enable='gte(t,${n(from)})*lt(t,${n(to)})'`;
    if (e.fade_out) chain += `,afade=t=out:st=${n(Math.max(from,to-e.fade_out/fps))}:d=${n(Math.min(e.fade_out/fps,to-from))}:enable='gte(t,${n(from)})*lt(t,${n(to)})'`;
    if (transition) chain += `,afade=t=in:d=${n(transition)}`;
    if (tail) chain += `,afade=t=out:st=${n(len)}:d=${n(tail)}`;
    chain += `,adelay=${Math.round(at*sequence.sample_rate)}S:all=1[${label}]`; filters.push(chain);audio.push(label);continue;
   }
   const from = e.from_frame ?? 0, to = e.to_frame ?? clip.duration;
   const parts = [[0,from,false],[from,to,true],[to,clip.duration + Math.round(tail*fps),false]].filter(([a,b]) => b > a);
   for (const [partStart,partEnd,affected] of parts) {
    const start=window?Math.max(partStart,window.start-clip.at):partStart,end=window?Math.min(partEnd,window.end-clip.at):partEnd;
    if(end<=start)continue;
    if(still&&(frame<clip.at+start||frame>=clip.at+end))continue;
    const fx = affected ? e : {scale:1,x:0,y:0,crop_left:0,crop_right:0,crop_top:0,crop_bottom:0};
    const name = `video${layer}`, output = `composite${layer++}`;
    const left = fx.crop_left || 0, right = fx.crop_right || 0, top = fx.crop_top || 0, bottom = fx.crop_bottom || 0;
    const scale=still?parameterValue(fx,'缩放','value',frame-clip.at,fx.scale||1):(fx.scale||1);
    const width = Math.max(2,Math.round(sequence.width * scale / 2) * 2), height = Math.max(2,Math.round(sequence.height * scale / 2) * 2);
    if (width > 16384 || height > 16384 || left+right >= 1 || top+bottom >= 1) throw Error('缩放或裁切参数超出范围');
    if(still){
     const elapsed=frame-clip.at-start,span=end-start;
     const fadeIn=affected&&e.fade_in?Math.min(1,elapsed/Math.min(e.fade_in,span)):1;
     const fadeOut=affected&&e.fade_out?Math.max(0,Math.min(1,(span-elapsed)/Math.min(e.fade_out,span))):1;
     frameLayers.push({clip_id:clip.id,resource_id:clip.resource_id,stream_index:clip.stream_index,source_time:seconds(clip.source_in)+(frame-clip.at)/fps*clip.speed,width,height,x:parameterValue(fx,'移动','x',frame-clip.at,fx.x||0),y:parameterValue(fx,'移动','y',frame-clip.at,fx.y||0),rotation:parameterValue(fx,'旋转','value',frame-clip.at,fx.rotation||0),crop:[left,top,right,bottom],brightness:fadeIn*fadeOut,fade_color:e.fade_color==='white'?1:0,opacity:parameterValue(fx,'透明度','value',frame-clip.at,fx.opacity??1)*(transition&&start===0?Math.min(1,(frame-clip.at)/(transition*fps)):1)});
    }
    const timing=still?`trim=duration=${n(Math.max(2/fps,2/fps*clip.speed))},setpts=(PTS-STARTPTS)/${n(clip.speed)},fps=${rate},setpts=PTS+${frame-clip.at-start}`:`trim=start=${n(seconds(clip.source_in) + start/fps*clip.speed-seek)}:end=${n(seconds(clip.source_in) + end/fps*clip.speed-seek)},setpts=(PTS-STARTPTS)/${n(clip.speed)},fps=${rate}`;
    const animatedScale=!still&&fx.parameter_keyframes?.some(k=>k.kind==='缩放'),scaleExpression=parameterExpression(fx,'缩放','value',`(n+${start})`,fx.scale||1);
    const scaling=animatedScale?`w='max(2,round(${sequence.width}*(${scaleExpression})/2)*2)':h='max(2,round(${sequence.height}*(${scaleExpression})/2)*2)':eval=frame`:`w=${width}:h=${height}`;
    const maximumScale=Math.max(fx.scale||1,...(fx.parameter_keyframes??[]).filter(k=>k.kind==='缩放').map(k=>k.value)),padWidth=Math.ceil(sequence.width*maximumScale/2)*2,padHeight=Math.ceil(sequence.height*maximumScale/2)*2;
    if(padWidth>16384||padHeight>16384)throw Error('缩放参数超出范围');
    // Rotate/geq require stable input dimensions. Keep animated scale centered
    // in a transparent fixed canvas before those filters consume the frame.
    const scaleCanvas=animatedScale?`,format=rgba,pad=${padWidth}:${padHeight}:(ow-iw)/2:(oh-ih)/2:color=black@0:eval=frame`:'';
    let chain = `[${source}]${timing},crop=w='iw*${n(1-left-right)}':h='ih*${n(1-top-bottom)}':x='iw*${n(left)}':y='ih*${n(top)}',scale=${scaling}:force_original_aspect_ratio=decrease${scaleCanvas},setsar=1,format=rgba`;
    const clock=still?String(frame-clip.at):`(t*${fps}+${start})`;
    const rotation=parameterExpression(fx,'旋转','value',clock,fx.rotation||0);
    if(rotation!=='0')chain+=`,rotate='(${rotation})*PI/180':ow='ceil(hypot(iw,ih)/2)*2':oh='ceil(hypot(iw,ih)/2)*2':c=none`;
    // FFmpeg treats a zero fade start as the first input PTS. A seeked still
    // already has a clip-local PTS, so retain the original zero-time origin.
    if(window)chain+=`,setpts=PTS+${start-partStart}`;
    const fadeOrigin=still||window?0.000001:0;
    if (affected && e.fade_in) chain += `,fade=t=in:st=${n(fadeOrigin)}:d=${n(Math.min(e.fade_in,partEnd-partStart)/fps)}:color=${e.fade_color || 'black'}`;
    if (affected && e.fade_out) chain += `,fade=t=out:st=${n(Math.max(fadeOrigin,(partEnd-partStart-e.fade_out)/fps))}:d=${n(Math.min(e.fade_out,partEnd-partStart)/fps)}:color=${e.fade_color || 'black'}`;
    const opacity=parameterExpression(fx,'透明度','value',still?String(frame-clip.at):`(T*${fps}+${partStart})`,fx.opacity??1);
    if(opacity!=='1')chain+=`,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*(${opacity})',format=rgba`;
    if (transition && partStart === 0) chain += `,fade=t=in:st=${n(fadeOrigin)}:d=${n(transition)}:alpha=1`;
    chain += still?`,setpts=PTS-STARTPTS+${frame}[${name}]`:window?`,setpts=PTS-STARTPTS+${clip.at+start}[${name}]`:`,setpts=PTS+${clip.at+start}[${name}]`;
    filters.push(chain,`[${canvas}][${name}]overlay=x='(W-w)/2+${still?parameterValue(fx,'移动','x',frame-clip.at,fx.x||0):parameterExpression(fx,'移动','x',`((t-${at})*${fps})`,fx.x||0)}':y='(H-h)/2+${still?parameterValue(fx,'移动','y',frame-clip.at,fx.y||0):parameterExpression(fx,'移动','y',`((t-${at})*${fps})`,fx.y||0)}':eof_action=pass:enable='gte(t,${n(at+start/fps)})*lt(t,${n(at+end/fps)})'[${output}]`);canvas=output;
   }
  }
 }
 if(!still){filters.push(`anullsrc=r=${sequence.sample_rate}:cl=stereo,atrim=duration=${n(duration)}[silence]`);
 filters.push(`[silence]${audio.map(a=>`[${a}]`).join('')}amix=inputs=${audio.length+1}:normalize=0:duration=first,alimiter=limit=0.95:level=0,atrim=duration=${n(duration)}[mix]`);}
 return {args,filters,canvas,cues,frameLayers,frames:still?1:window?window.end-window.start:frames,duration:still?1/fps:window?(window.end-window.start)/fps:duration,rate,tracks};
}

export function subtitleLayoutForSequence(sequence, fontSize = 36, scale = 1) {
 const { width, height } = sequence;
 const safeScale = scale > 0 ? scale : 1;
 const safeFont = fontSize > 0 ? fontSize : 36 * safeScale;
 const portrait = height > width;
 const marginH = Math.max(Math.round(40 * safeScale), Math.round(width * (portrait ? 0.08 : 0.06)));
 const marginV = Math.max(Math.round(36 * safeScale), Math.round(height * (portrait ? 0.10 : 0.055)));
 const outline = Number(Math.max(2 * safeScale, Math.min(6 * safeScale, safeFont * 0.06)).toFixed(2));
 const shadow = Number(Math.max(safeScale, Math.min(4 * safeScale, safeFont * 0.03)).toFixed(2));
 const usableWidth = Math.max(safeFont, width - marginH * 2);
 const pixelUnits = Math.floor((usableWidth / Math.max(1, safeFont)) * 2);
 const sourceLongEdge = Math.max(width, height) / safeScale;
 const maxUnits = sourceLongEdge >= 640 ? Math.min(pixelUnits, portrait ? 24 : 38) : Math.max(18, pixelUnits);
 return { marginH, marginV, outline, shadow, maxUnits, portrait };
}

function subtitleCharUnits(char) {
 if (char === '\u200D' || char === '\uFE0F' || /\p{Mark}/u.test(char)) return 0;
 if (/[\uFF61-\uFFDC\uFFE8-\uFFEE]/u.test(char)) return 1;
 return /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Extended_Pictographic}\u3000-\u303F\u30FC\uFF01-\uFF60\uFFE0-\uFFE6]/u.test(char) ? 2 : 1;
}

export function wrapSequenceSubtitle(text, maxUnits) {
 const lines = [];
 for (const paragraph of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
  const chars = [...(lines.length ? paragraph.trimStart() : paragraph)];
  let start = 0;
  do {
   let end = start, units = 0, boundary = start, boundaryUnits = 0, hasVisible = false;
   while (end < chars.length) {
    const char = chars[end], width = subtitleCharUnits(char);
    if (units > 0 && units + width > maxUnits) break;
    units += width;
    end++;
    if (!/\s/u.test(char)) hasVisible = true;
    if (hasVisible && /[\s，。！？；：、,.!?;:]/u.test(char)) {
     boundary = end;
     boundaryUnits = units;
    }
   }
   // Prefer a full line when the next character is itself a word separator.
   if (end < chars.length && !/\s/u.test(chars[end]) && boundaryUnits * 2 >= units && boundary > start) {
    end = boundary;
   }
   const line = chars.slice(start, end).join('');
   lines.push(end < chars.length ? line.trimEnd() : line);
   start = end;
   while (start < chars.length && /\s/u.test(chars[start])) start++;
  } while (start < chars.length);
 }
 return lines.join('\n');
}

async function subtitleFile(output, cues, sequence, scale = 1) {
 if (!cues.length) return undefined;
 const catalogue = await installedFonts(), fonts = catalogue.map(f=>f.family), defaultFont = ['Microsoft YaHei','Noto Sans CJK SC','Arial'].find(f=>fonts.includes(f)) || fonts[0];
 if (!defaultFont) throw Error('没有可用的本地字幕字体');
 const uniqueFonts = [...new Set(cues.map(c=>c.font || defaultFont))];
 for (const font of uniqueFonts) if (!fonts.includes(font)) throw Error(`字体不可用：${font}`);
 const resolved = await resolveFonts(uniqueFonts);
 // Multiple faces in a collection can share both fields recorded by the report.
 const records = new Map();
 for (const {family,sha256} of resolved) records.set(family+':'+sha256,{family,sha256});
 let ass = `[Script Info]\nScriptType: v4.00+\nWrapStyle: 0\nScaledBorderAndShadow: yes\nPlayResX: ${sequence.width}\nPlayResY: ${sequence.height}\n\n[V4+ Styles]\nFormat: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding\n`;
 const events = [];
 for (const [i,c] of cues.entries()) {
  const font = c.font || defaultFont;
  const layout = subtitleLayoutForSequence(sequence, c.size, scale);
  const { marginH, marginV, outline, shadow } = layout;
  ass += `Style: P${i},${font},${c.size ?? 36},&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,${outline},${shadow},2,${marginH},${marginH},${marginV},1\n`;
  const text = assText(wrapSequenceSubtitle(c.text, layout.maxUnits));
  events.push(`Dialogue: ${i},${assTime(Math.round(c.start*100))},${assTime(Math.round(c.end*100))},P${i},,0,0,0,,${text}\n`);
 }
 ass += '\n[Events]\nFormat: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text\n' + events.join('');
 const path=join(output,'subtitles.ass');await writeFile(path,ass,'utf8');return {path,fonts:[...records.values()]};
}

export async function renderSequenceCaptionFrame({sequence,cues,frame,output_dir:output},{run=runTool}={}) {
 await mkdir(output,{recursive:true});
 const subtitles=await subtitleFile(output,cues,sequence);if(!subtitles)return undefined;
 const path=join(output,'captions.png'),rate=`${sequence.fps.num}/${sequence.fps.den}`;
 await run('ffmpeg',['-v','error','-nostdin','-y','-f','lavfi','-i',`color=c=black@0:s=${sequence.width}x${sequence.height}:r=${rate},format=rgba`,'-vf',`setpts=PTS+${frame},ass=filename='${filterPath(subtitles.path)}':alpha=1`,'-frames:v','1','-threads','1',path],{timeoutMs:30_000});
 return readFile(path);
}

/** Seek only the visible sources. Drawing hosts render one requested source frame,
 * never a document-length PNG sequence; effects and subtitles use the movie graph. */
export async function renderSequenceFrame(input,{run=runTool,drawFrame}={}) {
 const {frame,output_dir:output}=input,sequence=structuredClone(input.sequence),fps=sequence.fps.num/sequence.fps.den;
 // Validate the target before opening drawing hosts or creating outputs.
 const total=Math.max(0,...selectedTracks(sequence).flatMap(t=>t.clips.map(c=>c.at+c.duration)));
 if(!Number.isSafeInteger(frame)||frame<0||frame>=total)throw Error('预览帧超出序列范围');
 await mkdir(output,{recursive:true});
 const resources=[...input.resources];
 const chosen=selectedTracks(sequence);
 for(const track of chosen){
  if(track.kind!=='video'&&!(track.kind==='code'&&!track.hidden))continue;
  const neighbors=visualNeighbors(chosen,track);
  for(const clip of track.clips){
   const {tailFrames:tail}=transitionContext(neighbors,clip);
   if(frame<clip.at||frame>=clip.at+clip.duration+tail)continue;
   const r=resources.find(r=>r.id===clip.resource_id);if(!r?.draw_document)continue;
   const doc=r.draw_document,sourceTime=seconds(clip.source_in)+(frame-clip.at)/fps*clip.speed;
   const sourceFrame=Math.min(doc.duration_frames-1,Math.max(0,Math.floor(sourceTime*doc.canvas.fps.num/doc.canvas.fps.den+1e-7)));
   const directory=join(output,'draw-'+createHash('sha256').update(clip.id).digest('hex').slice(0,16));
   const render=drawFrame??(await import('./unified-draw.mjs')).renderDrawSourceFrame;
   await render({document:doc,assets:r.assets,output_dir:directory,frame:sourceFrame});
   const id=r.id+':'+clip.id;resources.push({...r,id,kind:'image',draw_document:undefined,path:join(directory,'frame.png')});clip.resource_id=id;
  }
 }
 const graph=sequenceGraph(sequence,resources,{frame}),subtitles=await subtitleFile(output,graph.cues,sequence);
 const filters=[...graph.filters];let video=graph.canvas;
 if(subtitles){filters.push(`[${video}]ass=filename='${filterPath(subtitles.path)}'[subtitled]`);video='subtitled';}
 const temporary=join(output,'frame.partial.png'),final=join(output,'frame.png');
 await run('ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-y',...graph.args,'-filter_complex_threads','1','-filter_complex',filters.join(';'),'-map',`[${video}]`,'-frames:v','1','-fps_mode','passthrough','-threads','1',temporary],{timeoutMs:60_000});
 await rename(temporary,final);
 return {content_version:input.content_version,frame,sha256:await sequenceFileHash(final),width:sequence.width,height:sequence.height};
}

export async function renderSequence(input,{run=runTool,probe=probeMedia,prepareDrawFrames,hashFile=sequenceFileHash}={}) {
 const {output_dir:output,content_version:version,window,preview=false}=input;
 const {signal}=input;
 signal?.throwIfAborted();
 const sequence=structuredClone(input.sequence);let previewScale=1;
 const longestEdge=Math.max(sequence.width,sequence.height);
 if(preview&&longestEdge>960){
  previewScale=960/longestEdge;
  sequence.width=Math.max(2,Math.round(sequence.width*previewScale/2)*2);
  sequence.height=Math.max(2,Math.round(sequence.height*previewScale/2)*2);
  for(const track of sequence.tracks)for(const clip of track.clips){
   clip.effects.x*=previewScale;
   clip.effects.y*=previewScale;
   for(const keyframe of clip.effects.parameter_keyframes??[])if(keyframe.kind==='移动'){
    keyframe.x*=previewScale;
    keyframe.y*=previewScale;
   }
   for(const cue of clip.effects.subtitles??[])cue.size_px=(cue.size_px||36)*previewScale;
   if(track.kind==='subtitle'||clip.font_size)clip.font_size=Math.max(1,Math.round((clip.font_size||36)*previewScale));
  }
 }
 sequenceGraph(sequence,input.resources.map(r=>r.draw_document?{...r,path:join(output,'draw.png')}:r),{window});
 const draws=new Map();
 for(const r of input.resources) {
  const doc=r.draw_document;
  if(!doc)continue;
  const step=preview?Math.max(1,Math.ceil(doc.canvas.fps.num/doc.canvas.fps.den/8)):1;
  const usage=drawSourceUsage(sequence,r,window,step);
  if(usage)draws.set(r,{...usage,step});
 }
 const resources=[];
 let streamSpec,encodeDrawStream;
 for(const r of input.resources) {
  const usage=draws.get(r);
  // A hidden code clip still supplies the mixer's audio bindings.
  if(!usage){resources.push(r);continue;}
  const {range,step,visibleClipCount}=usage,doc=r.draw_document;
  const directory=join(output,'draw-sources',createHash('sha256').update(r.id+':'+r.sha256).digest('hex').slice(0,32));
  const options={frame_step:step,resource_id:r.id,document:doc,assets:r.assets,output_dir:directory,
   from_frame:range.from,to_frame:range.to,scale:preview?Math.min(1,sequence.width/doc.canvas.width):1,
   concurrency:input.draw_concurrency,signal};
  const source={...r,draw_start_frame:range.from,draw_frame_step:step};
  const frameCount=Math.ceil((range.to-range.from)/step);
  if(!preview&&run===runTool&&!prepareDrawFrames&&input.stream_draw!==false&&draws.size===1&&
     visibleClipCount===1&&(frameCount>=24||input.stream_draw===true)) {
   const draw=await import('./unified-draw.mjs');
   if(await draw.hasCompleteDrawFrameCache(options)) {
    // The complete range and bindings were already verified. Avoid a second full disk scan.
    resources.push({...source,path:join(directory,'%06d.png')});
   } else {
    streamSpec={document:doc,assets:r.assets,from:range.from,to:usage.streamTo,step,concurrency:input.draw_concurrency,allowEarlyExit:true};
    encodeDrawStream=draw.encodeDrawStream;
    resources.push({...source,path:'pipe:0',draw_stream:true});
   }
   continue;
  }
  const prepare=prepareDrawFrames??(await import('./unified-draw.mjs')).prepareDrawFrameSource;
  resources.push({...source,path:await prepare(options)});
 }
 const graph=sequenceGraph(sequence,resources,{window});await mkdir(output,{recursive:true});
 const snapshots=await checkSources(resources,hashFile);
 const encode=normalizeSequenceEncode(preview?null:input.encode);
 const subtitles=await subtitleFile(output,encode.subtitles==='sidecar'?[]:graph.cues,sequence,previewScale);
 if(encode.subtitles==='sidecar'&&graph.cues.length)await writeFile(join(output,'subtitles.srt'),srtDocument(graph.cues),'utf8');
 const filters=[...graph.filters];let video=graph.canvas;
 if (subtitles){filters.push(`[${video}]ass=filename='${filterPath(subtitles.path)}'[subtitled]`);video='subtitled';}
 if(encode.scale){filters.push(`[${video}]${encode.scale}[scaled]`);video='scaled';}
 let mix='mix';if(window){filters.push(`[${video}]setpts=PTS-STARTPTS[windowvideo]`,`[mix]atrim=start=${n(window.start/(sequence.fps.num/sequence.fps.den))}:end=${n(window.end/(sequence.fps.num/sequence.fps.den))},asetpts=PTS-STARTPTS[windowmix]`);video='windowvideo';mix='windowmix';}
 if(encode.loudness){filters.push(`[${mix}]loudnorm=I=${encode.loudness}:TP=-1.5:LRA=11[loud]`);mix='loud';}
 const threads=sequenceEncodeThreads(encode.threads,{preview});
 const filterThreads=sequenceFilterThreads(threads,{preview,explicit:Boolean(input.encode)&&!preview});
 const timeoutMs=sequenceEncodeTimeoutMs({duration:graph.duration,width:encode.width||encode.maxWidth||sequence.width,height:encode.height||encode.maxHeight||sequence.height,filterCount:filters.length,preview});
 if(encode.codec==='hevc'){const encoders=await run('ffmpeg',['-hide_banner','-encoders'],{timeoutMs:15_000,maxOutputBytes:1024*1024,signal});if(!/\blibx265\b/.test(encoders))throw Error('当前 FFmpeg 不支持 HEVC（libx265）');}
 const temporary=join(output,'rendering.mp4'),final=join(output,'program.mp4');
 const rateArgs=encode.fpsNum&&encode.fpsDen?['-r',`${encode.fpsNum}/${encode.fpsDen}`]:[];
 const encodeStartedMs=Date.now();
 const args=['-hide_banner','-loglevel','error',...(streamSpec?[]:['-nostdin']),'-y',...graph.args,'-filter_complex_threads',String(filterThreads),'-filter_complex',filters.join(';'),'-map',`[${video}]`,'-map',`[${mix}]`,'-frames:v',String(graph.frames),'-t',n(graph.duration),...sequenceVideoCodecArgs(encode,{preview,fps:sequence.fps.num/sequence.fps.den}),...rateArgs,'-threads',String(threads),'-pix_fmt','yuv420p','-c:a','aac','-ar',String(sequence.sample_rate),'-movflags',preview?'+frag_keyframe+empty_moov+default_base_moof':'+faststart',temporary];
 let media,sha256;
 try {
  if(streamSpec) {
   const stage=await mkdtemp(join(tmpdir(),'vac-draw-stream-'));
   try {await encodeDrawStream(args,{...streamSpec,output_dir:stage,timeoutMs,signal});}
   finally {await rm(stage,{recursive:true,force:true});}
  } else await run('ffmpeg',args,{timeoutMs,signal});
  media=await probe(temporary,{signal});const durationSlack=encode.loudness||encode.fpsNum?0.5:2/(sequence.fps.num/sequence.fps.den);if (!media.video || !media.audio || Math.abs(media.duration-graph.duration)>durationSlack) throw Error('节目输出验证失败');
  sha256=await sequenceFileHash(temporary);
  await recheckSources(snapshots,encodeStartedMs,hashFile);
  signal?.throwIfAborted();
  await rename(temporary,final);
 } catch(error) {
  await rm(temporary,{force:true});
  throw error;
 }
 const basic_quality=preview?{sha256,status:'not_checked',audio_status:'not_checked',video_status:'not_checked',issues:[]}:await inspectBasicQuality({path:final,sha256,duration:graph.duration,...sequenceExpectations(sequence,resources,selectedTracks(sequence))},{run});
 const report={schema_version:2,content_version:version,sha256,basic_quality,frames:graph.frames,duration:graph.duration,width:media.video.width,height:media.video.height,fps:encode.fpsNum&&encode.fpsDen?{num:encode.fpsNum,den:encode.fpsDen}:sequence.fps,scope_group:sequence.scope_group || '',fonts:subtitles?.fonts || []};

 await writeFile(join(output,'sequence.json'),JSON.stringify({schema_version:2,sequence,resources:resources.map(({path,assets,draw_stream,...r})=>({...r,...(assets?{assets:assets.map(({path,...asset})=>asset)}:{})}))},null,2));
 await writeFile(join(output,'program.json'),JSON.stringify(report,null,2));if(preview)await rm(join(output,'draw-sources'),{recursive:true,force:true});return report;
}

export async function waveform(input,{run=runTool}={}) {
 const info=await stat(input.path);if (!info.isFile() || !(input.duration>0) || input.duration>24*3600) throw Error('波形源无效');
 // astats emits one peak per bounded time bucket instead of copying PCM hours
 // into the process. This is a display cache, not a transcription request.
 const bins=1000, samples=Math.max(1,Math.ceil(input.duration*8000/bins));
 const output=await run('ffmpeg',['-hide_banner','-loglevel','info','-nostdin','-i',input.path,'-map',`0:${input.stream_index}`,'-vn','-af',`aresample=8000,aformat=sample_fmts=flt:channel_layouts=mono,asetnsamples=n=${samples}:p=1,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.Peak_level:file=-`,'-f','null','-'],{timeoutMs:60_000,maxOutputBytes:1024*1024});
 const peaks=[...output.matchAll(/lavfi\.astats\.Overall\.Peak_level=(-?inf|[-+\d.]+)/g)].map(m=>m[1]==='-inf'?0:Math.min(1,10**(Number(m[1])/20)));
 return {peaks,duration:input.duration,stream_index:input.stream_index};
}
