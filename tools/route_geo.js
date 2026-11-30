// 重算地圖路線的實際道路（ROUTE_GEO）：列出八天晴雨兩版 autoLegs＋交通總覽 TXLEGS 的開車／計程車／巴士／步行，
// 用 FOSSGIS OSRM（routing.openstreetmap.de：routed-car、routed-foot）算路、Douglas-Peucker 簡化，改寫 index.html 的 ROUTE_GEO。
// 鐵道（|rail，京成アクセス特急）那幾筆照舊保留。需要 Playwright 與能連 routing.openstreetmap.de 的環境（trip-sites）。
// 用法：node tools/route_geo.js [index.html]
const fs=require('fs'),path=require('path');const FILE=path.resolve(process.argv[2]||'index.html');
let pw;try{pw=require('playwright');}catch(e){pw=require('/opt/node22/lib/node_modules/playwright/index.js');}
// 終點吸到錯的路（例如河的對岸）時，只算到這個點，最後一小段直線
const VIA={}; // 終點會吸到對岸的路時，在這裡加中途點：{'a|b|mode':[緯度,經度]}
function dp(pts,eps){const m=p=>[p[1]*111320*Math.cos(p[0]*Math.PI/180),p[0]*110570],q=pts.map(m),keep=new Uint8Array(pts.length);keep[0]=keep[pts.length-1]=1;
  const st=[[0,pts.length-1]];while(st.length){const [i,j]=st.pop();let bd=0,bi=-1;const [ax,ay]=q[i],[bx,by]=q[j],dx=bx-ax,dy=by-ay,L2=dx*dx+dy*dy;
    for(let k=i+1;k<j;k++){let t=L2?((q[k][0]-ax)*dx+(q[k][1]-ay)*dy)/L2:0;t=Math.max(0,Math.min(1,t));const d=Math.hypot(q[k][0]-ax-t*dx,q[k][1]-ay-t*dy);if(d>bd){bd=d;bi=k;}}
    if(bd>eps){keep[bi]=1;st.push([i,bi],[bi,j]);}}return pts.filter((_,i)=>keep[i]);}
(async()=>{
  const b=await pw.chromium.launch(),p=await b.newPage();await p.goto('file://'+FILE);await p.waitForTimeout(1500);
  const {legs,P}=await p.evaluate(()=>{const o=new Set();DAYS.forEach(d=>[d.stops,d.rainStops].forEach(S=>S&&autoLegs(d,S).forEach(l=>o.add(l.a+'|'+l.b+'|'+l.mode))));
    (typeof TXLEGS!=='undefined'?TXLEGS:[]).forEach(([a,b,m])=>o.add(a+'|'+b+'|'+m));return {legs:[...o].filter(k=>/\|(car|taxi|bus|walk)$/.test(k)),P};});
  await b.close();
  const out={};
  for(const k of legs){const [a,bb,mode]=k.split('|'),A=P[a],B=P[bb],end=VIA[k]||B,walk=mode==='walk';
    const url=`https://routing.openstreetmap.de/${walk?'routed-foot':'routed-car'}/route/v1/${walk?'foot':'driving'}/${A[1]},${A[0]};${end[1]},${end[0]}?overview=full&geometries=geojson`;
    let j;for(let t=0;t<4&&!(j&&j.code==='Ok');t++){try{j=await (await fetch(url)).json();}catch(e){}if(!(j&&j.code==='Ok'))await new Promise(r=>setTimeout(r,2000*(t+1)));}
    if(!(j&&j.code==='Ok')){console.log('✗',k,'算不出來（保留原本的畫法）');continue;}
    const R=j.routes[0],km=R.distance/1000;let g=dp(R.geometry.coordinates.map(c=>[c[1],c[0]]),km<3?6:km<15?15:km<60?35:60).map(q=>[+q[0].toFixed(5),+q[1].toFixed(5)]);
    g[0]=A;if(VIA[k])g.push(B);else g[g.length-1]=B;out[k]=g;console.log(k,km.toFixed(1)+' km',Math.round(R.duration/60)+' 分',g.length+' 點');
    await new Promise(r=>setTimeout(r,700));}
  let s=fs.readFileSync(FILE,'utf8');const i=s.indexOf('const ROUTE_GEO={\n'),j=s.indexOf('\n};\n',i);if(i<0||j<0)throw new Error('找不到 ROUTE_GEO');
  const rail=s.slice(i+18,j).split('\n').filter(l=>/^ '[^']*\|rail'/.test(l)).map(l=>l.replace(/,$/,''));
  const road=Object.entries(out).map(([k,v])=>` '${k}':${JSON.stringify(v)}`);
  s=s.slice(0,i+18)+[...rail,...road].join(',\n')+s.slice(j);fs.writeFileSync(FILE,s);
  console.log(`ROUTE_GEO：鐵道 ${rail.length} 段＋道路 ${road.length} 段`);
})();
