// 「用 Claude 查店家資料」的後端（Cloudflare Workers，貼進 Cloudflare 後台就能用，不需要安裝任何東西）。
// 行程網站把店名／Google 地圖連結送過來，這裡確認對方是記帳工具裡這趟行程的成員，再呼叫 Claude API
// （開網路搜尋）查營業時間、公休、價位、訂位、Tabelog 分數等，整理成表單欄位回傳。
//
// Cloudflare 後台要設定的（Settings → Variables and Secrets）：
//   ANTHROPIC_API_KEY  （類型選 Secret）Claude Console 建的 API 金鑰。不要寫進這個檔案、不要貼在對話裡。
//   ALLOW_ORIGIN       （選填）預設 https://jerry940080.github.io
//   DAILY_USER         （選填）每個人每天最多查幾次，預設 15
//   DAILY_ALL          （選填）全部人加起來每天最多幾次，預設 60
// 要讓上面兩個次數上限生效，還要建一個 KV 命名空間並綁定成 AIQ（Settings → Bindings → KV namespace）。
// 沒綁 AIQ 就不限次數，只靠 Claude Console 的每月花費上限擋。
//
// 這支程式直接用 fetch 呼叫 Claude API（沒有用官方 SDK），因為 Cloudflare 後台直接貼程式碼的方式不能安裝套件。

const MODEL = 'claude-sonnet-5-5'; // 2026-12-04 從 Opus 5.5 改成 Sonnet 5.5（價格一半）
const FS = 'https://firestore.googleapis.com/v1/projects/trip-tools-21847/databases/(default)/documents/trips/';
const FB_KEY = 'AIzaSyBL1D01Tdjqd1_gjJtXFaJdEo0GsLgz-7M'; // 記帳工具的 Firebase 網頁金鑰（本來就公開在網站上）
const TRIPS = new Set(['IzuAtami-trip']);

const SESS = {
  type: 'object', additionalProperties: false,
  required: ['hours', 'last_order', 'price', 'menu', 'reservation'],
  properties: {
    hours: { type: 'string', description: '這個時段的營業時間，例：11:30–14:00。不知道就空字串' },
    last_order: { type: 'string', description: '最後點餐，例：L.O. 13:30' },
    price: { type: 'string', description: '每人價位，例：¥2,000–3,000' },
    menu: { type: 'string', description: '這個時段主要吃什麼、招牌菜，一句話' },
    reservation: { type: 'string', description: '這個時段要不要訂、怎麼訂' },
  },
};
const SUBMIT = {
  name: 'submit_shop',
  description: '查完之後，用這個工具回傳整理好的店家資料。查不到的欄位留空字串、空陣列或 null，不要猜。',
  strict: true,
  input_schema: {
    type: 'object', additionalProperties: false,
    required: ['found', 'name', 'cuisine', 'address', 'lat', 'lng', 'meals', 'hours', 'closed', 'closed_irregular',
      'lunch', 'dinner', 'reservation_kind', 'reservation_how', 'price', 'google_rating', 'tabelog', 'intro', 'caveats', 'sources'],
    properties: {
      found: { type: 'boolean', description: '有沒有確定找到這家店' },
      name: { type: 'string', description: '店名（日文原名）' },
      cuisine: { type: 'string', description: '料理類型，繁體中文短詞，例：海鮮丼・金目鯛' },
      address: { type: 'string', description: '日文地址' },
      lat: { type: ['number', 'null'] }, lng: { type: ['number', 'null'] },
      meals: { type: 'array', items: { type: 'string', enum: ['早餐', '午餐', '晚餐'] }, description: '有營業的餐別' },
      hours: { type: 'string', description: '沒分午晚、或只有一段時的營業時間' },
      closed: { type: 'array', items: { type: 'integer' }, description: '固定公休星期，0＝週日、1＝週一…6＝週六' },
      closed_irregular: { type: 'boolean', description: '是否有不定休' },
      lunch: SESS, dinner: SESS,
      reservation_kind: { type: 'string', enum: ['need', 'no', 'cant', ''], description: 'need＝建議訂位、no＝不用訂、cant＝不接受訂位（排隊）' },
      reservation_how: { type: 'string', description: '怎麼訂：電話、Tabelog、官網、Hot Pepper…' },
      price: { type: 'string', description: '沒分午晚時的每人價位' },
      google_rating: { type: ['number', 'null'] }, tabelog: { type: ['number', 'null'] },
      intro: { type: 'string', description: '繁體中文 2–3 句介紹：特色、招牌、要注意的事' },
      caveats: { type: 'string', description: '資料可能不準的地方（例：營業時間是 2024 年的資料）' },
      sources: { type: 'array', items: { type: 'string' }, description: '用到的網頁網址，最多 5 個' },
    },
  },
};

const json = (o, s, h) => new Response(JSON.stringify(o), { status: s || 200, headers: { 'Content-Type': 'application/json; charset=utf-8', ...h } });
const today = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); // 日本日期

async function claude(env, body) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2026-10-21', 'anthropic-beta': 'server-side-fallback-2026-07-01' },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw { status: r.status, msg: (j.error && j.error.message) || 'Claude API 錯誤' };
  return j;
}

async function lookup(env, q) {
  const sys = '你幫一群台灣旅客整理日本餐廳資料，給行程網站的「新增店家」表單用。用 web_search／web_fetch 查這家店的最新資訊'
    + '（Tabelog、Google 地圖、官網、Hot Pepper、Retty 都可以），然後一定要呼叫 submit_shop 回傳。'
    + '營業時間、公休要以最新、最可信的來源為準；來源互相矛盾或太舊就寫在 caveats。查不到的欄位留空，不要猜。'
    + '午晚營業時間不同的店，分別填 lunch、dinner；只有一段就填 hours。文字用繁體中文，店名與地址保留日文。';
  const user = `店名或線索：${q.q || '（沒填）'}\nGoogle 地圖連結：${q.url || '（沒有）'}\n大概在：${q.area || '（不確定）'}\n旅行日期：2027 年 2 月（${q.when || '日期未定'}）`;
  const base = {
    model: MODEL, max_tokens: 16000, system: sys, fallbacks: 'default',
    output_config: { effort: 'low' },
    tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 3 }, { type: 'web_fetch_20260209', name: 'web_fetch', max_uses: 2 }, SUBMIT],
    tool_choice: { type: 'auto' },
  };
  const messages = [{ role: 'user', content: user }];
  let nudged = false, usage = { input_tokens: 0, output_tokens: 0 };
  for (let i = 0; i < 6; i++) {
    const res = await claude(env, { ...base, messages });
    if (res.usage) { usage.input_tokens += res.usage.input_tokens || 0; usage.output_tokens += res.usage.output_tokens || 0; }
    if (res.stop_reason === 'refusal') throw { status: 422, msg: 'Claude 拒絕了這次查詢' };
    const call = (res.content || []).find(b => b.type === 'tool_use' && b.name === 'submit_shop');
    if (call) return { shop: call.input, usage, model: res.model };
    messages.push({ role: 'assistant', content: res.content });
    if (res.stop_reason === 'pause_turn') continue; // 伺服器端搜尋還沒做完，原樣送回去讓它接著做
    if (nudged) break;
    nudged = true;
    messages.push({ role: 'user', content: '請用 submit_shop 工具回傳整理好的結果（查不到的欄位留空）。' });
  }
  throw { status: 502, msg: 'Claude 沒有回傳結果，請再試一次' };
}

async function bump(env, uid) {
  if (!env.AIQ) return null;
  const d = today(), ku = `u:${d}:${uid}`, ka = `a:${d}`;
  const [nu, na] = await Promise.all([env.AIQ.get(ku), env.AIQ.get(ka)]).then(a => a.map(x => +x || 0));
  const LU = +env.DAILY_USER || 15, LA = +env.DAILY_ALL || 60;
  if (nu >= LU) throw { status: 429, msg: `你今天已經查了 ${nu} 次（每人每天上限 ${LU} 次），明天再試` };
  if (na >= LA) throw { status: 429, msg: `大家今天已經查了 ${na} 次（每天上限 ${LA} 次），明天再試` };
  const opt = { expirationTtl: 3 * 86400 };
  await Promise.all([env.AIQ.put(ku, String(nu + 1), opt), env.AIQ.put(ka, String(na + 1), opt)]);
  return { user: nu + 1, userMax: LU };
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const allow = (env.ALLOW_ORIGIN || 'https://jerry940080.github.io').split(',').map(s => s.trim());
    const cors = allow.includes(origin) ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {};
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '86400' } });
    if (req.method !== 'POST') return json({ ok: true, hint: '行程網站「用 Claude 查店家資料」的後端，正常運作中' }, 200, cors);
    if (!cors['Access-Control-Allow-Origin']) return json({ error: '不允許的來源' }, 403);
    if (!env.ANTHROPIC_API_KEY) return json({ error: '後端還沒設定 ANTHROPIC_API_KEY' }, 500, cors);
    try {
      const tok = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      const q = await req.json().catch(() => ({}));
      const trip = TRIPS.has(q.trip) ? q.trip : 'IzuAtami-trip';
      if (!tok) throw { status: 401, msg: '要先登入記帳' };
      // 用登入者自己的憑證讀行程文件：Firestore 規則只讓這趟的成員讀得到，讀得到就是成員（憑證也由 Google 驗過）
      const m = await fetch(FS + trip + '?key=' + FB_KEY + '&mask.fieldPaths=owner', { headers: { Authorization: 'Bearer ' + tok } });
      if (!m.ok) throw { status: 403, msg: '只有記帳工具裡這趟行程的成員可以用' };
      let uid = 'x';
      try { uid = JSON.parse(atob(tok.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).user_id || 'x'; } catch (e) { }
      const clip = (s, n) => String(s || '').slice(0, n);
      const qq = { q: clip(q.q, 120), url: clip(q.url, 600), area: clip(q.area, 120), when: clip(q.when, 60) };
      if (!qq.q && !qq.url) throw { status: 400, msg: '要有店名或 Google 地圖連結' };
      const quota = await bump(env, uid);
      const out = await lookup(env, qq);
      return json({ ok: true, ...out, quota }, 200, cors);
    } catch (e) {
      return json({ error: e.msg || String(e.message || e) }, e.status || 500, cors);
    }
  },
};
