import type { PartMeta } from '../meta.js';

export type PagePart = { id: string; src: string } & PartMeta;

/**
 * The preview page of a puppet: one HTML file with the art in it. It plays
 * the clips, and each joint can be turned by hand. `parent` is the id of a part.
 */
export function puppetPage(title: string, parts: PagePart[]): string {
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
const parts=${JSON.stringify(parts).replaceAll('<', '\\u003c')}, root=parts.find(p=>p.role==='plate'), clips=root.animations||{};
const cv=document.querySelector('canvas'), g=cv.getContext('2d'), by=Object.fromEntries(parts.map(p=>[p.id,p])), hand={}, ui={};
const x0=Math.min(...parts.map(p=>p.x)), y0=Math.min(...parts.map(p=>p.y));
let clip=clips.idle?'idle':null, start=performance.now();
const rest={a:0,dx:0,dy:0,sx:1,sy:1};
function pose(id,t){
  const keys=clip&&clips[clip].keys[id]; if(!keys) return rest;
  if(t<=keys[0].t) return {...rest,...keys[0]};
  for(let i=1;i<keys.length;i++) if(t<=keys[i].t){
    const a={...rest,...keys[i-1]}, b={...rest,...keys[i]}, u=(t-a.t)/(b.t-a.t), e=(1-Math.cos(Math.PI*u))/2, o={};
    for(const k in rest) o[k]=a[k]+(b[k]-a[k])*e;
    return o;
  }
  return {...rest,...keys.at(-1)};
}
function matrix(p,t){
  const s=pose(p.id,t), x=p.x+p.joint.x, y=p.y+p.joint.y;
  const m=p.parent?matrix(by[p.parent],t):new DOMMatrix();
  return m.translate(x+s.dx,y+s.dy).rotate(s.a+(hand[p.id]||0)).scale(s.sx,s.sy).translate(-x,-y);
}
const all=()=>[...parts].sort((a,b)=>a.z-b.z);
let view;
function draw(now){
  let t=now-start;
  if(clip){const c=clips[clip]; if(c.loop) t%=c.durationMs; else if(t>c.durationMs) play(clips.idle?'idle':null), t=0;}
  const w=Math.max(...parts.map(p=>p.x+p.img.width))-x0, h=Math.max(...parts.map(p=>p.y+p.img.height))-y0, k=Math.min(cv.width/w,cv.height/h)*.78;
  view=new DOMMatrix().translate((cv.width-w*k)/2,(cv.height-h*k)/2).scale(k).translate(-x0,-y0);
  g.setTransform(1,0,0,1,0,0); g.clearRect(0,0,cv.width,cv.height);
  for(const p of all()){p.m=view.multiply(matrix(p,t)); g.setTransform(p.m); g.drawImage(p.img,p.x,p.y);}
  if(dots.checked) for(const p of parts){const q=p.m.transformPoint(new DOMPoint(p.x+p.joint.x,p.y+p.joint.y)); g.setTransform(1,0,0,1,0,0); g.beginPath(); g.arc(q.x,q.y,11,0,7); g.fillStyle='#fff'; g.fill(); g.lineWidth=5; g.strokeStyle='#e0245e'; g.stroke();}
  requestAnimationFrame(draw);
}
function play(name){clip=name; start=performance.now(); for(const b of document.querySelectorAll('#clips button')) b.classList.toggle('on',(b.dataset.c||null)===name);}
for(const name of [...Object.keys(clips),null]){const b=document.createElement('button'); b.type='button'; b.textContent=name||'rest'; b.dataset.c=name||''; b.onclick=()=>play(name); document.querySelector('#clips').append(b);}
function turn(id,v){hand[id]=v; ui[id].value=v; ui[id].nextSibling.textContent=Math.round(v)+'°';}
for(const p of parts){const l=document.createElement('label'), r=Object.assign(document.createElement('input'),{type:'range',min:-90,max:90,value:0}); r.oninput=()=>turn(p.id,+r.value); l.append(p.id,r,Object.assign(document.createElement('span'),{textContent:'0°'})); ui[p.id]=r; document.querySelector('#joints').append(l);}
let held;
const at=e=>{const r=cv.getBoundingClientRect(); return new DOMPoint((e.clientX-r.left)*cv.width/r.width,(e.clientY-r.top)*cv.height/r.height);};
const angle=(p,q)=>{const j=p.m.transformPoint(new DOMPoint(p.x+p.joint.x,p.y+p.joint.y)); return Math.atan2(q.y-j.y,q.x-j.x)*180/Math.PI;};
cv.onpointerdown=e=>{const q=at(e); for(const p of all().reverse()){const l=p.m.inverse().transformPoint(q), x=l.x-p.x, y=l.y-p.y; if(x<0||y<0||x>=p.img.width||y>=p.img.height||!p.px[(Math.floor(y)*p.img.width+Math.floor(x))*4+3]) continue; held={p,a:angle(p,q),v:hand[p.id]||0}; cv.setPointerCapture(e.pointerId); return;}};
cv.onpointermove=e=>{if(!held) return; const d=((angle(held.p,at(e))-held.a+540)%360)-180; turn(held.p.id,Math.max(-90,Math.min(90,held.v+d)));};
cv.onpointerup=cv.onpointercancel=()=>{held=null;};
const dots=document.querySelector('#dots');
Promise.all(parts.map(p=>new Promise(ok=>{p.img=new Image(); p.img.onload=()=>{const c=Object.assign(document.createElement('canvas'),{width:p.img.width,height:p.img.height}), x=c.getContext('2d'); x.drawImage(p.img,0,0); p.px=x.getImageData(0,0,c.width,c.height).data; ok();}; p.img.src=p.src;}))).then(()=>{play(clip); requestAnimationFrame(draw);});
</script>`;
}
