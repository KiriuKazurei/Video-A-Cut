export {drawFrameContext,drawNodeRange} from '../../../../contracts/draw-time.mjs';

// Shared by the browser scene and the exporter's visual equality check.
export function drawKeyframeValues(node,time) {
 const at=time.parent_frame-node.from,keys=node.keyframes;
 const b=keys.find(k=>k.frame>=at)??keys.at(-1),a=[...keys].reverse().find(k=>k.frame<=at)??keys[0];
 const progress=b.frame===a.frame?0:(at-a.frame)/(b.frame-a.frame);
 const opacity=a.opacity!==undefined&&b.opacity!==undefined
  ? a.opacity+(b.opacity-a.opacity)*progress : node.opacity??1;
 return {x:a.x+(b.x-a.x)*progress,y:a.y+(b.y-a.y)*progress,opacity};
}
