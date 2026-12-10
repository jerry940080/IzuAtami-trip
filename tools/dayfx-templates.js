// 換天過場動畫樣板：window.dayFx(variant, fromIdx, toIdx, cb)  variant = 'A'|'B'|'C'|'D'
(function(){
const css=`
#dfx{position:fixed;inset:0;z-index:10000;pointer-events:none;overflow:hidden;font-family:Figtree,"Noto Sans TC",sans-serif;--ink:#3b2a1e;--ac:#c67139;--ol:#7a8a5e;--pp:#f5ead8}
#dfx .vl{position:absolute;inset:0;background:rgba(245,234,216,.5);backdrop-filter:blur(5px) saturate(.8);-webkit-backdrop-filter:blur(5px) saturate(.8);opacity:0;transition:opacity .35s ease}
#dfx.in .vl{opacity:1}#dfx.out .vl{opacity:0;transition:opacity .6s ease}
#dfx .ttl{position:absolute;left:50%;top:calc(50% + var(--ty,120px));transform:translate(-50%,10px);opacity:0;text-align:center;color:var(--ink);white-space:nowrap;transition:all .4s cubic-bezier(.2,1,.3,1)}
#dfx .ttl{max-width:88vw}#dfx .ttl small{display:block;white-space:normal;max-width:min(88vw,560px);margin:4px auto 0;line-height:1.35}#dfx .ttl b{display:block;font-size:clamp(20px,3vw,30px);font-weight:800}#dfx .ttl small{font-size:clamp(12px,1.4vw,15px);opacity:.65;font-weight:600}
#dfx.sh .ttl{opacity:1;transform:translate(-50%,0)}#dfx.out .ttl{opacity:0;transform:translate(-50%,-8px);transition:all .4s ease-in}

/* A 日期列 */
#dfx .A{position:absolute;left:50%;top:46%;transform:rotate(-9deg);opacity:0;transition:opacity .35s}
#dfx.in .A{opacity:1}#dfx.out .A{opacity:0;transition:opacity .5s}
#dfx .A .row{position:absolute;left:0;top:0;transition:transform .62s cubic-bezier(.65,0,.25,1)}
#dfx .A .d{position:absolute;transform:translate(-50%,-50%) scale(.55);transform-origin:50% 50%;color:var(--ink);opacity:.45;text-align:center;transition:transform .62s cubic-bezier(.65,0,.25,1),opacity .62s,color .62s}
#dfx .A .d i{display:block;font-style:normal;font-family:Caprasimo,Georgia,serif;font-size:clamp(70px,11vw,120px);line-height:.9}
#dfx .A .d s{text-decoration:none;font-size:clamp(14px,1.8vw,20px);font-weight:800;letter-spacing:.1em}
#dfx .A .d.c{transform:translate(-50%,-50%) scale(1);opacity:1;color:var(--ac)}
#dfx .A .d.c s{display:inline-block;background:var(--ink);color:#fff;border-radius:99px;padding:2px 12px;margin-top:6px}

/* B 撕日曆 */
#dfx .B{position:absolute;left:50%;top:44%;width:clamp(200px,26vw,270px);height:clamp(230px,30vw,310px);transform:translate(-50%,-50%) scale(.9);opacity:0;perspective:900px;transition:all .4s cubic-bezier(.2,1.1,.3,1)}
#dfx.in .B{opacity:1;transform:translate(-50%,-50%) scale(1)}#dfx.out .B{opacity:0;transform:translate(-50%,-56%) scale(.96);transition:all .45s ease-in}
#dfx .B .pg{position:absolute;inset:0;background:#fffdf8;border-radius:16px;box-shadow:0 14px 40px rgba(60,40,20,.22);overflow:hidden;text-align:center;color:var(--ink);transform-origin:50% 0;backface-visibility:hidden}
#dfx .B .pg .hd{background:var(--ac);color:#fff;font-weight:800;letter-spacing:.2em;font-size:15px;padding:10px 0 8px;position:relative}
#dfx .B .pg .hd:before,#dfx .B .pg .hd:after{content:"";position:absolute;top:-6px;width:10px;height:18px;border-radius:5px;background:#5a3b22;left:28%}#dfx .B .pg .hd:after{left:auto;right:28%}
#dfx .B .pg i{display:block;font-style:normal;font-family:Caprasimo,Georgia,serif;font-size:clamp(90px,12vw,130px);line-height:1;margin-top:14px}
#dfx .B .pg s{text-decoration:none;font-weight:800;font-size:18px}
#dfx .B .pg em{display:block;font-style:normal;margin-top:6px;font-size:13px;font-weight:700;color:var(--ol);letter-spacing:.12em}
#dfx .B .pg.old{z-index:2}
#dfx .B .pg.old.tear{animation:dTear .75s cubic-bezier(.5,0,.75,.4) forwards}
@keyframes dTear{0%{transform:rotateX(0)}35%{transform:rotateX(-38deg) rotateZ(-3deg)}100%{transform:translate(-30px,520px) rotateX(-70deg) rotateZ(-24deg);opacity:0}}
#dfx .B.back .pg.old.tear{animation:dUnTear .7s cubic-bezier(.3,.6,.4,1) forwards}
@keyframes dUnTear{0%{transform:translate(0,0)}100%{transform:translate(0,-600px) rotate(8deg);opacity:0}}

/* C 數字滾動 */
#dfx .vC{--h:clamp(110px,15vw,170px);position:absolute;left:50%;top:44%;transform:translate(-50%,-50%);display:flex;align-items:center;gap:clamp(10px,2vw,22px);color:var(--ink);opacity:0;transition:opacity .35s}
#dfx.in .vC{opacity:1}#dfx.out .vC{opacity:0;transition:opacity .45s}
#dfx .vC .clb{font-family:Caprasimo,Georgia,serif;font-size:clamp(46px,7vw,84px);line-height:1}
#dfx .vC .cw{height:clamp(110px,15vw,170px);overflow:hidden;position:relative;-webkit-mask:linear-gradient(transparent,#000 22%,#000 78%,transparent);mask:linear-gradient(transparent,#000 22%,#000 78%,transparent)}
#dfx .vC .cc{transition:transform .9s cubic-bezier(.7,0,.2,1)}
#dfx .vC .cc i{display:block;height:clamp(110px,15vw,170px);line-height:clamp(110px,15vw,170px);font-style:normal;font-family:Caprasimo,Georgia,serif;font-size:clamp(110px,15vw,170px);color:var(--ac);text-align:center}
#dfx .vC .cdt{white-space:nowrap;display:flex;flex-direction:column;gap:2px;font-weight:800}
#dfx .vC .cdt .cw2{height:34px;overflow:hidden}#dfx .vC .cdt .cc2{transition:transform .9s .08s cubic-bezier(.7,0,.2,1)}
#dfx .vC .cdt .cc2 span{display:block;height:34px;line-height:34px;font-size:26px}
#dfx .vC .cdt small{font-size:13px;opacity:.6;letter-spacing:.15em}

/* D 照片卡 */
#dfx .D{position:absolute;left:50%;top:44%;width:clamp(260px,34vw,440px);aspect-ratio:4/3;transform:translate(-50%,-50%)}
#dfx .D .cd{position:absolute;inset:0;border-radius:20px;overflow:hidden;background:#c9a07a center/cover no-repeat;box-shadow:0 18px 50px rgba(50,30,15,.3);transition:transform .7s cubic-bezier(.6,0,.2,1),opacity .7s}
#dfx .D .cd:after{content:"";position:absolute;inset:0;background:linear-gradient(transparent 40%,rgba(30,18,8,.72))}
#dfx .D .cd .tx{position:absolute;left:18px;right:18px;bottom:14px;color:#fff;z-index:1}
#dfx .D .cd .tx i{font-style:normal;font-family:Caprasimo,Georgia,serif;font-size:clamp(40px,5.5vw,64px);line-height:1}
#dfx .D .cd .tx s{text-decoration:none;font-weight:800;font-size:16px;margin-left:8px;vertical-align:8px}
#dfx .D .cd .tx b{display:block;font-size:clamp(16px,2vw,21px);margin-top:4px}
#dfx .D .cd .dy{position:absolute;left:16px;top:14px;z-index:1;background:var(--ac);color:#fff;font-weight:800;font-size:13px;letter-spacing:.12em;border-radius:99px;padding:4px 12px}
#dfx .D .cd.old{transform:scale(.9);opacity:0}#dfx.in .D .cd.old{transform:scale(1);opacity:1}
#dfx .D .cd.new{transform:translateX(var(--sx)) rotate(var(--sr));opacity:0}
#dfx .D.go .cd.old{transform:translateX(calc(var(--sx)*-1)) rotate(calc(var(--sr)*-1)) scale(.85);opacity:0}
#dfx .D.go .cd.new{transform:none;opacity:1}
#dfx.out .D .cd.new{transform:translateY(-20px) scale(.96);opacity:0;transition:all .45s ease-in}
`;
function hero(d){const St=(typeof STAYS!=='undefined'?STAYS:[]),sk=new Set(St.map(x=>x.key));
  const ks=[...(d.stops||[]).map(s=>s.card),...(d.cards||[])].filter(Boolean);
  const im=k=>{const L=[].concat(IMG[k]||[]),S=St.find(x=>x.key===k);return L[S&&S.hero||0]||L[0];};
  const k=ks.find(k=>!sk.has(k)&&IMG[k])||ks.find(k=>IMG[k]);return k?im(k):'';}
const dd=d=>{const [m,dy]=d.date.split('/');return {m:+m,d:+dy};};
window.dayFx=function(v,a,b,cb){if(document.getElementById('dfx')){cb&&cb();return;}
  if(!document.getElementById('dfxCss')){const st=document.createElement('style');st.id='dfxCss';st.textContent=css;document.head.appendChild(st);}
  const A=DAYS[a],B=DAYS[b],dir=b>a?1:-1,o=document.createElement('div');o.id='dfx';
  const mob=innerWidth<640;let h='<div class="vl"></div>',T={cb:650,sh:700,out:1700,rm:2400};
  const ttl=`<div class="ttl"><b>${B.title}</b><small>${B.sub||''}</small></div>`;
  if(v==='A'){const gap=mob?118:Math.min(190,innerWidth*.15);
    let ds='';DAYS.forEach((d,i)=>{ds+=`<div class="d${i===a?' c':''}" data-i="${i}" style="left:${i*gap}px;top:${-i*gap*.0}px"><i>${dd(d).d}</i><s>${d.wd}・DAY ${d.n}</s></div>`;});
    h+=`<div class="A"><div class="row" style="transform:translateX(${-a*gap}px)">${ds}</div></div>`+ttl;o.style.setProperty('--ty',mob?'110px':'140px');T={cb:900,sh:950,out:1750,rm:2400};}
  if(v==='B'){const pg=(d,c)=>{const x=dd(d);return `<div class="pg ${c}"><div class="hd">${x.m} 月・FEB</div><i>${x.d}</i><s>星期${d.wd}</s><em>DAY ${d.n}</em></div>`;};
    h+=`<div class="B${dir<0?' back':''}">${dir>0?pg(B,'')+pg(A,'old'):pg(A,'')+pg(B,'old')}</div>`+ttl;o.style.setProperty('--ty',mob?'200px':'230px');T={cb:950,sh:1000,out:1850,rm:2500};}
  if(v==='C'){const lo=Math.min(a,b),hi=Math.max(a,b),list=DAYS.slice(lo,hi+1);
    const nums=list.map(d=>`<i>${d.n}</i>`).join(''),dts=list.map(d=>`<span>${d.date}（${d.wd}）</span>`).join('');
    const st=dir>0?0:list.length-1;h+=`<div class="vC"><span class="clb">DAY</span><div class="cw"><div class="cc" style="transform:translateY(calc(var(--h) * -${st}))">${nums}</div></div>
      <div class="cdt"><small>DATE</small><div class="cw2"><div class="cc2" style="transform:translateY(-${st*34}px)">${dts}</div></div></div></div>`+ttl;
    o.style.setProperty('--ty',mob?'140px':'150px');o._fin=dir>0?list.length-1:0;T={cb:1000,sh:1050,out:1800,rm:2450};}
  if(v==='D'){const card=(d,c,im)=>{const x=dd(d);return `<div class="cd ${c}" style="${im?`background-image:url('${im}')`:''}"><span class="dy">DAY ${d.n}</span><div class="tx"><i>${x.m}/${x.d}</i><s>${d.wd}</s><b>${d.title}</b></div></div>`;};
    h+=`<div class="D" style="--sx:${dir*(mob?120:70)}%;--sr:${dir*6}deg">${card(A,'old',hero(A))}${card(B,'new',hero(B))}</div>`;T={cb:900,sh:9e9,out:1850,rm:2450};}
  o.innerHTML=h;document.documentElement.appendChild(o);void o.offsetWidth;o.classList.add('in');
  if(v==='A')setTimeout(()=>{const g=o.querySelector('.row');g.style.transform=`translateX(${-b*(mob?118:Math.min(190,innerWidth*.15))}px)`;
    o.querySelectorAll('.A .d').forEach(e=>e.classList.toggle('c',+e.dataset.i===b));},380);
  if(v==='B')setTimeout(()=>o.querySelector('.pg.old').classList.add('tear'),480);
  if(v==='C')setTimeout(()=>{o.querySelector('.cc').style.transform=`translateY(calc(var(--h) * -${o._fin}))`;o.querySelector('.cc2').style.transform=`translateY(-${o._fin*34}px)`;},300);
  if(v==='D')setTimeout(()=>o.querySelector('.D').classList.add('go'),420);
  setTimeout(()=>{try{cb&&cb();}catch(e){console.error(e);}},T.cb);
  setTimeout(()=>o.classList.add('sh'),T.sh);
  setTimeout(()=>{o.classList.remove('in','sh');o.classList.add('out');},T.out);
  setTimeout(()=>o.remove(),T.rm);};
})();
