import type { PartMeta } from '../meta.js';

export type PagePart = { id: string; src: string } & PartMeta;

/**
 * The preview page of a puppet: one HTML file with the art in it. It plays
 * the clips, and each joint can be turned by hand. `parent` is the id of a part.
 * `side` is the side view of a puppet with a `turn`.
 */
export function puppetPage(title: string, parts: PagePart[], side?: PagePart[]): string {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>
<style>
body{margin:0;min-height:100vh;display:flex;flex-wrap:wrap;gap:24px;justify-content:center;align-items:center;font:15px system-ui;color:#fff;background:linear-gradient(#0b4a94,#2596be 45%,#8fd9a8 70%,#fbeeb0)}
canvas{width:min(94vw,620px);touch-action:none;cursor:grab}
form{background:#0b2c55d9;border-radius:16px;padding:16px;width:270px}
button{font:inherit;border:0;border-radius:10px;padding:8px 12px;margin:0 6px 12px 0;background:#ffffff26;color:#fff;cursor:pointer}
button.on{background:#ff8fa0;color:#3b1830}
label{display:grid;grid-template-columns:90px 1fr 42px;gap:8px;align-items:center;margin:6px 0}
label.check{display:block}
input[type=range]{width:100%}
</style>
<canvas width="1240" height="1240"></canvas>
<form onsubmit="return false"><div id="clips"></div><div id="joints"></div>
<label class="check"><input type="checkbox" id="dots"> Show joints</label>
<p>Drag a limb, or use a slider, to turn its joint.</p></form>
<script>
const every=${JSON.stringify(parts).replaceAll('<', '\\u003c')}, side=${JSON.stringify(side ?? []).replaceAll('<', '\\u003c')}, parts=every.filter(p=>!p.face), root=parts.find(p=>p.role==='plate'), clips=root.animations||{}, turning=side.length?root.turn:null;
const cv=document.querySelector('canvas'), g=cv.getContext('2d'), hand={}, ui={};
for(const set of [every,side]) for(const p of set) p.set=set;
const x0=Math.min(...parts.map(p=>p.x)), y0=Math.min(...parts.map(p=>p.y));
let clip=clips.idle?'idle':null, start=performance.now();
const rest={a:0,dx:0,dy:0,sx:1,sy:1};
const clipOf=set=>clip==='turn'&&turning?turning.clips[set===side?'side':'front']:set===every&&clip?clips[clip]:null;
// The art a limb shows now: its own, or one of its faces.
function shown(p,t){const c=clipOf(p.set), keys=c&&c.faces&&c.faces[p.id]; let id=null; for(const k of keys||[]) if(t>=k.t) id=k.id; return id?p.set.find(f=>f.id===id):p;}
function pose(set,id,t){
  const c=clipOf(set), keys=c&&c.keys[id]; if(!keys) return rest;
  if(t<=keys[0].t) return {...rest,...keys[0]};
  for(let i=1;i<keys.length;i++) if(t<=keys[i].t){
    const a={...rest,...keys[i-1]}, b={...rest,...keys[i]}, u=(t-a.t)/(b.t-a.t), e=c.linear?u:(1-Math.cos(Math.PI*u))/2, o={};
    for(const k in rest) o[k]=a[k]+(b[k]-a[k])*e;
    return o;
  }
  return {...rest,...keys.at(-1)};
}
function matrix(p,t){
  const s=pose(p.set,p.id,t), x=p.x+p.joint.x, y=p.y+p.joint.y;
  const m=p.parent?matrix(p.set.find(q=>q.id===p.parent),t):new DOMMatrix();
  return m.translate(x+s.dx,y+s.dy).rotate(s.a+(p.set===every&&hand[p.id]||0)).scale(s.sx,s.sy).translate(-x,-y);
}
// The bending end is drawn in slices across its spine. Each slice turns a little more than the one before it, and the tip moves later than the start.
function drawBent(p,t){
  const b=p.bend, N=96, fx=p.x+b.from.x, fy=p.y+b.from.y, L=Math.hypot(b.to.x-b.from.x,b.to.y-b.from.y), ds=L/N, dir=Math.atan2(b.to.y-b.from.y,b.to.x-b.from.x), far=p.img.width+p.img.height, c=clipOf(p.set);
  const slice=(x,y,turn,s,from,to)=>{g.save(); g.translate(x,y); g.rotate(dir+turn); g.beginPath(); g.rect(from-s,-far,to-from,far*2); g.clip(); g.translate(-s,0); g.rotate(-dir); g.translate(-fx,-fy); g.drawImage(p.img,p.x,p.y); g.restore();};
  let x=fx, y=fy, turn=0;
  const cuts=[];
  for(let i=0;i<N;i++){
    let at=t-b.lagMs*(i+.5)/N; if(c&&at<0) at=c.loop?at+c.durationMs:0;
    const step=(pose(p.set,b.id,at).a+(p.set===every&&hand[b.id]||0))*Math.PI/180/N, mid=turn+step/2, over=1+Math.abs(step)*L*.35;
    cuts.push([x,y,mid,i*ds,i*ds-over,(i+1)*ds+over]);
    x+=Math.cos(dir+mid)*ds; y+=Math.sin(dir+mid)*ds; turn+=step;
  }
  slice(x,y,turn,L,L-1,far);
  for(const s of cuts.reverse()) slice(...s);
  slice(fx,fy,0,0,-far,1);
}
const all=()=>[...parts].sort((a,b)=>a.z-b.z);
let view;
// The turn and then the same turn back, with a pause at each side.
function drawTurn(now){
  const T=turning.durationMs, wait=600, u=now%(2*(T+wait)), t=u<T+wait?Math.max(0,Math.min(T,u-wait/2)):T-Math.max(0,Math.min(T,u-T-wait*1.5));
  const set=t>=turning.swap[0]&&t<turning.swap[1]?every:side, sb=side.find(p=>p.role==='plate'), o=turning.offset;
  const half=Math.max(...side.map(p=>Math.max(sb.joint.x-p.x,p.x+p.img.width-sb.joint.x))), top=Math.min(...side.map(p=>p.y-sb.joint.y),...parts.map(p=>p.y-root.joint.y+o.y)), end=Math.max(...side.map(p=>p.y+p.img.height-sb.joint.y),...parts.map(p=>p.y+p.img.height-root.joint.y+o.y)), k=Math.min(cv.width/half/2,cv.height/(end-top))*.92;
  const at=set===side?{x:-sb.joint.x,y:-sb.joint.y}:{x:o.x-root.joint.x,y:o.y-root.joint.y};
  view=new DOMMatrix().translate(cv.width/2,cv.height/2).scale(k).translate(0,-(top+end)/2).translate(at.x,at.y);
  g.setTransform(1,0,0,1,0,0); g.clearRect(0,0,cv.width,cv.height);
  for(const p of set.filter(p=>!p.face).sort((a,b)=>a.z-b.z)){p.m=view.multiply(matrix(p,t)); g.setTransform(p.m); if(p.bend) drawBent(p,t); else g.drawImage(shown(p,t).img,p.x,p.y);}
}
function draw(now){
  let t=now-start;
  if(clip==='turn'&&turning) return drawTurn(t), requestAnimationFrame(draw);
  if(clip){const c=clips[clip]; if(c.loop) t%=c.durationMs; else if(t>c.durationMs) play(clips.idle?'idle':null), t=0;}
  const w=Math.max(...parts.map(p=>p.x+p.img.width))-x0, h=Math.max(...parts.map(p=>p.y+p.img.height))-y0, k=Math.min(cv.width/w,cv.height/h)*.78;
  view=new DOMMatrix().translate((cv.width-w*k)/2,(cv.height-h*k)/2).scale(k).translate(-x0,-y0);
  g.setTransform(1,0,0,1,0,0); g.clearRect(0,0,cv.width,cv.height);
  for(const p of all()){p.m=view.multiply(matrix(p,t)); g.setTransform(p.m); if(p.bend) drawBent(p,t); else g.drawImage(shown(p,t).img,p.x,p.y);}
  if(dots.checked) for(const p of parts){const q=p.m.transformPoint(new DOMPoint(p.x+p.joint.x,p.y+p.joint.y)); g.setTransform(1,0,0,1,0,0); g.beginPath(); g.arc(q.x,q.y,11,0,7); g.fillStyle='#fff'; g.fill(); g.lineWidth=5; g.strokeStyle='#e0245e'; g.stroke();}
  requestAnimationFrame(draw);
}
function play(name){clip=name; start=performance.now(); for(const b of document.querySelectorAll('#clips button')) b.classList.toggle('on',(b.dataset.c||null)===name);}
for(const name of [...Object.keys(clips),...(turning&&!clips.turn?['turn']:[]),null]){const b=document.createElement('button'); b.type='button'; b.textContent=name||'rest'; b.dataset.c=name||''; b.onclick=()=>play(name); document.querySelector('#clips').append(b);}
function turn(id,v){hand[id]=v; ui[id].value=v; ui[id].nextSibling.textContent=Math.round(v)+'°';}
for(const p of [...parts,...parts.filter(p=>p.bend).map(p=>p.bend)]){const l=document.createElement('label'), r=Object.assign(document.createElement('input'),{type:'range',min:-90,max:90,value:0}); r.oninput=()=>turn(p.id,+r.value); l.append(p.id,r,Object.assign(document.createElement('span'),{textContent:'0°'})); ui[p.id]=r; document.querySelector('#joints').append(l);}
let held;
const at=e=>{const r=cv.getBoundingClientRect(); return new DOMPoint((e.clientX-r.left)*cv.width/r.width,(e.clientY-r.top)*cv.height/r.height);};
const angle=(p,q)=>{const j=p.m.transformPoint(new DOMPoint(p.x+p.joint.x,p.y+p.joint.y)); return Math.atan2(q.y-j.y,q.x-j.x)*180/Math.PI;};
cv.onpointerdown=e=>{if(clip==='turn'&&turning) return; const q=at(e); for(const p of all().reverse()){const l=p.m.inverse().transformPoint(q), x=l.x-p.x, y=l.y-p.y; if(x<0||y<0||x>=p.img.width||y>=p.img.height||!p.px[(Math.floor(y)*p.img.width+Math.floor(x))*4+3]) continue; held={p,a:angle(p,q),v:hand[p.id]||0}; cv.setPointerCapture(e.pointerId); return;}};
cv.onpointermove=e=>{if(!held) return; const d=((angle(held.p,at(e))-held.a+540)%360)-180; turn(held.p.id,Math.max(-90,Math.min(90,held.v+d)));};
cv.onpointerup=cv.onpointercancel=()=>{held=null;};
const dots=document.querySelector('#dots');
Promise.all([...every,...side].map(p=>new Promise(ok=>{p.img=new Image(); p.img.onload=()=>{const c=Object.assign(document.createElement('canvas'),{width:p.img.width,height:p.img.height}), x=c.getContext('2d'); x.drawImage(p.img,0,0); p.px=x.getImageData(0,0,c.width,c.height).data; ok();}; p.img.src=p.src;}))).then(()=>{play(clip); requestAnimationFrame(draw);});
</script>`;
}
