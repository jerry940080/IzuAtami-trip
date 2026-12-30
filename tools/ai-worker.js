// 「查店家資料」的後端（Cloudflare Workers，貼進 Cloudflare 後台就能用，不需要安裝任何東西）。
// 行程網站把店名／Google 地圖連結送過來，這裡確認對方是記帳工具裡這趟行程的成員，然後：
//   1. 先用 Google Places API 查「事實」：店名、地址、座標、營業時間、公休、Google 評分、照片（準確）
//   2. 再叫 Claude API（開網路搜尋）補 Google 沒有的：Tabelog 分數、最後點餐、招牌菜、怎麼訂位、中文介紹
// 沒設 Google 金鑰、或這個月 Google 額度用完，就只用 Claude（準確度差一些）。
//
// Cloudflare 後台要設定的（Settings → Variables and Secrets）：
//   ANTHROPIC_API_KEY   （類型選 Secret）Claude Console 建的 API 金鑰。不要寫進這個檔案、不要貼在對話裡。
//   GOOGLE_PLACES_KEY   （類型選 Secret）Google Cloud 建的 API 金鑰（只開 Places API (New)）。
//   ALLOW_ORIGIN        （選填）預設 https://jerry940080.github.io
//   MONTHLY_USER        （選填）每個人每個月最多查幾次，預設 250（日本時間每月 1 日歸零）
//   MONTHLY_ALL         （選填）全部人加起來每個月最多幾次，預設 500（兩個人在用：250 × 2；對齊 Google 每月 500 次）
//                       （2026-12-29 起改成每月計算，舊的 DAILY_USER／DAILY_ALL 已經不用了，可以刪掉）
//   MONTHLY_GOOGLE      （選填）Google 文字搜尋、店家詳細資料每月最多各打幾次，預設 500（免費額度最少的是每月 1,000 次）
//   MONTHLY_PHOTOS      （選填）Google 照片每月最多抓幾張，預設 900（照片每月免費約 1,000 張，以官方價目表為準）
//   YOUTUBE_KEY         （選填，類型選 Secret）Google Cloud 的 API 金鑰，要開「YouTube Data API v3」（可以和 Places 同一把，只要在金鑰限制裡多勾這個 API）。
//                       有設就用 YouTube 官方搜尋找介紹影片；沒設就請 Claude 用網路搜尋找，準確度差一些。
//   DAILY_YOUTUBE       （選填）每天最多呼叫 YouTube 搜尋幾次，預設 90（每次 100 單位，免費每天 10,000 單位）
//   MONTHLY_ROUTES      （選填）Google 大眾運輸路線（Routes API）每月最多查幾次，預設 1000。同一段路查過就存在 KV 60 天，大家共用、不重算。
//                       要在 Google Cloud 啟用「Routes API」，並在 GOOGLE_PLACES_KEY 那把金鑰的限制裡多勾 Routes API。
// 一定要建一個 KV 命名空間並綁定成 AIQ（Settings → Bindings → KV namespace）：
//   沒綁 AIQ 就不限 Claude 的次數，而且為了不超出 Google 免費額度，**沒綁 AIQ 就完全不呼叫 Google**。
//
// 這支程式直接用 fetch 呼叫 API（沒有用官方 SDK），因為 Cloudflare 後台直接貼程式碼的方式不能安裝套件。

const MODEL = 'claude-sonnet-5-5'; // 2026-12-04 從 Opus 5.5 改成 Sonnet 5.5（價格一半）
const FS = 'https://firestore.googleapis.com/v1/projects/trip-tools-21847/databases/(default)/documents/trips/';
const FB_KEY = 'AIzaSyBL1D01Tdjqd1_gjJtXFaJdEo0GsLgz-7M'; // 記帳工具的 Firebase 網頁金鑰（本來就公開在網站上）
const TRIPS = new Set(['IzuAtami-trip']);
const GP = 'https://places.googleapis.com/v1/';
// Place Details 要的欄位：有 rating／regularOpeningHours 這類欄位，整次就照最高級（Enterprise）計價
const G_FIELDS = 'id,displayName,formattedAddress,location,rating,userRatingCount,regularOpeningHours,priceLevel,priceRange,'
  + 'primaryTypeDisplayName,googleMapsUri,businessStatus,reservable,servesBreakfast,servesLunch,servesDinner,photos';
const G_CAND = 10;  // 每家最多抓幾張候選照片（每張算一次 Place Photos；Google 一家最多給 10 張）
// 候選照片由 Claude 看過分類後，挑成這個組合（照這個順序，第一張是封面）
const PICK = [['food', 6], ['storefront', 2], ['interior', 2]]; // 變更（二百二十八）：最多 10 張（Google 一家最多給 10 張候選）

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
      'lunch', 'dinner', 'reservation_kind', 'reservation_how', 'price', 'google_rating', 'tabelog', 'intro', 'caveats', 'sources', 'videos'],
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
      videos: { type: 'array', items: { type: 'string' }, description: '介紹這家店的 YouTube 影片網址（美食 Vlog、探店、電視節目），最多 4 個；一定要是真的找到的網址，沒有就空陣列' },
    },
  },
};

const json = (o, s, h) => new Response(JSON.stringify(o), { status: s || 200, headers: { 'Content-Type': 'application/json; charset=utf-8', ...h } });
const jst = () => new Date(Date.now() + 9 * 3600e3).toISOString();
const today = () => jst().slice(0, 10); // 日本日期
const month = () => jst().slice(0, 7);

/* ---------- Google Places ---------- */

// 每個計價項目各自一個月計數（ts＝文字搜尋、pd＝店家詳細資料、ph＝照片）。打之前先 +1，超過上限就不打。
// 變更（二百二十九）：一次預留 want 個，只寫一次 KV。Cloudflare KV 同一個 key 每秒只能寫一次，
// 原本每抓一張照片就寫一次 g:月份:ph，連寫 10 次會被拒絕、整次查詢失敗；計數寫入失敗也不再讓查詢失敗。
async function gTake(env, sku, want = 1) {
  if (!env.AIQ) return 0;
  const k = `g:${month()}:${sku}`, n = +(await env.AIQ.get(k)) || 0, L = sku === 'ph' ? (+env.MONTHLY_PHOTOS || 900) : sku === 'rt' ? (+env.MONTHLY_ROUTES || 1000) : (+env.MONTHLY_GOOGLE || 500);
  const take = Math.max(0, Math.min(want, L - n));
  if (!take) return 0;
  await env.AIQ.put(k, String(n + take), { expirationTtl: 40 * 86400 }).catch(() => { });
  return take;
}
async function gLeft(env) {
  if (!env.AIQ) return null;
  const L = +env.MONTHLY_GOOGLE || 500, LP = +env.MONTHLY_PHOTOS || 900;
  const [n, np] = await Promise.all([env.AIQ.get(`g:${month()}:pd`), env.AIQ.get(`g:${month()}:ph`)]).then(a => a.map(x => +x || 0));
  return { used: n, max: L, photos: np, photosMax: LP };
}

// 短網址展開、從 Google 地圖網址讀店名與座標
async function gParseUrl(url) {
  if (!/^https:\/\//.test(url || '')) return {};
  let u = url;
  for (let i = 0; i < 5 && /goo\.gl|g\.co\//.test(u); i++) {
    const r = await fetch(u, { redirect: 'manual' }).catch(() => null);
    const loc = r && r.headers.get('Location');
    if (!loc) break;
    u = new URL(loc, u).href;
  }
  try { const x = new URL(u); if (/consent\.google/.test(x.host) && x.searchParams.get('continue')) u = x.searchParams.get('continue'); } catch (e) { }
  let name = '', lat = null, lng = null;
  const m = u.match(/\/maps\/place\/([^/?#]+)/);
  if (m) { try { name = decodeURIComponent(m[1].replace(/\+/g, ' ')); } catch (e) { name = m[1]; } }
  let c = u.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/) || u.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
  if (!c) { try { const q = new URL(u).searchParams.get('q') || ''; c = q.match(/^(-?\d+\.\d+),\s*(-?\d+\.\d+)$/); if (!c && q && !name) name = q; } catch (e) { } }
  if (c) { lat = +c[1]; lng = +c[2]; }
  if (/^-?\d+\.\d+,\s*-?\d+\.\d+$/.test(name)) name = '';
  return { name, lat, lng, url: u };
}

const hm = o => String(o.hour || 0).padStart(2, '0') + ':' + String(o.minute || 0).padStart(2, '0');
const mins = s => +s.slice(0, 2) * 60 + +s.slice(3);
// regularOpeningHours.periods → 公休星期、午晚營業時間
function gHours(oh) {
  const out = { closed: [], hours: '', lunch: '', dinner: '', note: '', meals: [] };
  const P = (oh && oh.periods) || [];
  if (!P.length) return out;
  if (P.length === 1 && !P[0].close) { out.hours = '24 小時'; out.meals = ['早餐', '午餐', '晚餐']; return out; }
  const day = [[], [], [], [], [], [], []];
  for (const p of P) { if (!p.open || p.open.day == null) continue; day[p.open.day].push([hm(p.open), p.close ? hm(p.close) : '24:00']); }
  day.forEach(a => a.sort((x, y) => mins(x[0]) - mins(y[0])));
  out.closed = day.map((a, i) => a.length ? -1 : i).filter(i => i >= 0);
  const cnt = {};
  day.forEach(a => { if (a.length) { const k = a.map(s => s.join('–')).join('|'); cnt[k] = (cnt[k] || 0) + 1; } });
  const keys = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a]);
  if (!keys.length) return out;
  const segs = keys[0].split('|').map(s => s.split('–'));
  for (const [a, b] of segs) {
    const s = mins(a), e = b <= a ? mins(b) + 1440 : mins(b), txt = a + '–' + b;
    if (segs.length === 1 && s < 15 * 60 && e >= 17 * 60) { out.hours = txt; if (s < 10 * 60) out.meals.push('早餐'); out.meals.push('午餐', '晚餐'); }
    else if (s < 15 * 60) { out.lunch = out.lunch ? out.lunch + '、' + txt : txt; if (s < 10 * 60 && !out.meals.includes('早餐')) out.meals.push('早餐'); if (!out.meals.includes('午餐')) out.meals.push('午餐'); }
    else { out.dinner = out.dinner ? out.dinner + '、' + txt : txt; if (!out.meals.includes('晚餐')) out.meals.push('晚餐'); }
  }
  if (keys.length > 1 && oh.weekdayDescriptions) out.note = '每天時間不一樣：' + oh.weekdayDescriptions.join('；');
  return out;
}
const PRICE_LV = { PRICE_LEVEL_FREE: '免費', PRICE_LEVEL_INEXPENSIVE: '¥（便宜）', PRICE_LEVEL_MODERATE: '¥¥（中等）', PRICE_LEVEL_EXPENSIVE: '¥¥¥（偏貴）', PRICE_LEVEL_VERY_EXPENSIVE: '¥¥¥¥（很貴）' };
function gPrice(pl) {
  const pr = pl.priceRange, n = x => x && x.units != null ? Number(x.units).toLocaleString('en-US') : '';
  if (pr && pr.startPrice) { const a = n(pr.startPrice), b = n(pr.endPrice); return '¥' + a + (b ? '–' + b : ' 以上'); }
  return PRICE_LV[pl.priceLevel] || '';
}
function b64(buf) {
  const u = new Uint8Array(buf); let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
}

async function google(env, q) {
  const key = env.GOOGLE_PLACES_KEY;
  if (!key) return { skip: '沒有設定 Google 金鑰' };
  if (!env.AIQ) return { skip: '沒有綁 KV（AIQ），為了不超出 Google 免費額度，先不查 Google' };
  const pu = await gParseUrl(q.url);
  const text = [pu.name || q.q, pu.name ? '' : q.area].filter(Boolean).join(' ');
  if (!text) return { skip: '沒有店名可以查 Google' };
  const H = { 'X-Goog-Api-Key': key, 'Content-Type': 'application/json' };
  if (!await gTake(env, 'ts')) return { skip: '這個月 Google 額度用完了' };
  const body = { textQuery: text, languageCode: 'ja', regionCode: 'JP', pageSize: 1 };
  const blat = pu.lat != null ? pu.lat : q.lat, blng = pu.lat != null ? pu.lng : q.lng;
  if (blat != null && blng != null) body.locationBias = { circle: { center: { latitude: blat, longitude: blng }, radius: 300 } };
  const ts = await fetch(GP + 'places:searchText', { method: 'POST', headers: { ...H, 'X-Goog-FieldMask': 'places.id' }, body: JSON.stringify(body) });
  const tj = await ts.json().catch(() => ({}));
  if (!ts.ok) return { skip: 'Google 查詢失敗：' + ((tj.error && tj.error.message) || ts.status) };
  const id = tj.places && tj.places[0] && tj.places[0].id;
  if (!id) return { skip: 'Google 地圖上找不到這家店' };
  if (!await gTake(env, 'pd')) return { skip: '這個月 Google 額度用完了' };
  const pd = await fetch(GP + 'places/' + encodeURIComponent(id) + '?languageCode=ja&regionCode=JP', { headers: { ...H, 'X-Goog-FieldMask': G_FIELDS } });
  const p = await pd.json().catch(() => ({}));
  if (!pd.ok) return { skip: 'Google 查詢失敗：' + ((p.error && p.error.message) || pd.status) };
  const h = gHours(p.regularOpeningHours);
  const meals = [];
  if (p.servesBreakfast) meals.push('早餐');
  if (p.servesLunch) meals.push('午餐');
  if (p.servesDinner) meals.push('晚餐');
  const photos = [], photoBy = [];
  // 變更（二百三十）：記下照片為什麼抓不到（額度用完、Google 拒絕…），回給網站顯示
  let photoWhy = '';
  const nG = (p.photos || []).length;
  const room = q.photos && nG ? await gTake(env, 'ph', Math.min(G_CAND, nG)) : 0;
  if (q.photos && !nG) photoWhy = 'Google 上這家店沒有照片';
  else if (q.photos && !room) photoWhy = `這個月的照片額度用完了（每月上限 ${+env.MONTHLY_PHOTOS || 900} 張，Cloudflare 變數 MONTHLY_PHOTOS）`;
  const bad = {};
  for (const ph of (p.photos || []).slice(0, room)) {
    const r = await fetch(GP + ph.name + '/media?maxWidthPx=480&maxHeightPx=480&key=' + encodeURIComponent(key)).catch(() => null);
    if (!r || !r.ok) { const st = r ? r.status : '連不上'; bad[st] = (bad[st] || 0) + 1; continue; }
    const ty = (r.headers.get('Content-Type') || '').split(';')[0];
    if (!/^image\/(jpeg|png|webp)$/.test(ty)) continue;
    const buf = await r.arrayBuffer();
    if (buf.byteLength > 150 * 1024) continue;
    photos.push({ ty, d: b64(buf), by: (ph.authorAttributions || []).map(a => a.displayName).filter(Boolean) });
  }
  if (q.photos && room && !photos.length) {
    const ks = Object.keys(bad);
    photoWhy = ks.includes('429') ? 'Google 拒絕抓照片（429：Google Cloud 的照片每日配額 GetPhotoMediaRequest per day 用完了，明天再試，或到 Google Cloud 配額頁調高）'
      : ks.includes('403') ? 'Google 拒絕抓照片（403：金鑰沒有開放 Places API (New) 的照片，或帳單有問題）'
      : ks.length ? 'Google 抓照片失敗（' + ks.map(k => k + '×' + bad[k]).join('、') + '）' : '照片都太大或格式不對，沒有可用的';
  }
  return {
    photoWhy,
    found: true, id, closedForGood: p.businessStatus === 'CLOSED_PERMANENTLY',
    name: (p.displayName && p.displayName.text) || '', address: p.formattedAddress || '',
    lat: p.location ? p.location.latitude : null, lng: p.location ? p.location.longitude : null,
    rating: typeof p.rating === 'number' ? p.rating : null, ratingCount: p.userRatingCount || 0,
    type: (p.primaryTypeDisplayName && p.primaryTypeDisplayName.text) || '',
    price: gPrice(p), mapsUrl: p.googleMapsUri || '', reservable: p.reservable,
    hasHours: !!(p.regularOpeningHours && (p.regularOpeningHours.periods || []).length),
    closed: h.closed, hours: h.hours, lunch: h.lunch, dinner: h.dinner, hoursNote: h.note,
    meals: meals.length ? meals : h.meals, photos, photoBy,
  };
}

/* ---------- Claude ---------- */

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

async function lookup(env, q, g) {
  let sys = '你幫一群台灣旅客整理日本餐廳資料，給行程網站的「新增店家」表單用。用 web_search／web_fetch 查這家店的最新資訊'
    + '（Tabelog、Google 地圖、官網、Hot Pepper、Retty 都可以），然後一定要呼叫 submit_shop 回傳。'
    + '營業時間、公休要以最新、最可信的來源為準；來源互相矛盾或太舊就寫在 caveats。查不到的欄位留空，不要猜。'
    + '午晚營業時間不同的店，分別填 lunch、dinner；只有一段就填 hours。文字用繁體中文，店名與地址保留日文。'
    + (q.noVideoSearch ? 'videos 留空陣列。' : '另外順便找介紹這家店的 YouTube 影片（探店、美食 Vlog、電視節目），把真的找到的網址放進 videos，不要自己編網址。');
  let user = `店名或線索：${q.q || '（沒填）'}\nGoogle 地圖連結：${q.url || '（沒有）'}\n大概在：${q.area || '（不確定）'}\n旅行日期：2027 年 2 月（${q.when || '日期未定'}）`;
  if (g && g.found) {
    sys += '使用者已經從 Google 地圖拿到這家店的店名、地址、座標、營業時間、公休、Google 評分，以那份資料為準，不要再查這些。'
      + '你只要補：Tabelog 分數（tabelog）、最後點餐（lunch/dinner.last_order）、招牌菜（menu）、每人價位（price）、要不要訂與怎麼訂（reservation_kind、reservation_how）、'
      + '繁體中文的料理類型（cuisine）與介紹（intro）、有沒有不定休（closed_irregular）。確認你查到的是同一家店（地址要對得上）。';
    user += `\n\nGoogle 地圖資料：店名 ${g.name}／地址 ${g.address}／類型 ${g.type || '—'}／營業 ${g.hours || [g.lunch && '午 ' + g.lunch, g.dinner && '晚 ' + g.dinner].filter(Boolean).join('、') || '—'}`
      + `／公休 ${g.closed.length ? g.closed.map(i => '日一二三四五六'[i]).join('、') : '無固定公休'}／Google ${g.rating ?? '—'}（${g.ratingCount} 則）`;
  }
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

// 讓 Claude 看候選照片、分類，再挑成 PICK 的組合
const KINDS = ['food', 'storefront', 'interior', 'menu', 'other'];
const SORT = {
  name: 'sort_photos', strict: true,
  description: '回傳每張照片的分類。',
  input_schema: {
    type: 'object', additionalProperties: false, required: ['photos'],
    properties: { photos: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['i', 'kind', 'dish', 'signature', 'good'],
      properties: {
        i: { type: 'integer', description: '第幾張（從 0 開始）' },
        kind: { type: 'string', enum: KINDS, description: 'food＝料理特寫、storefront＝從外面看的店門口／招牌、interior＝店內座位與環境、menu＝菜單、other＝其他（人像、模糊、和店無關）' },
        dish: { type: 'string', description: 'food 才填：是什麼料理（繁體中文短詞），用來避免挑到同一道菜；其他留空' },
        signature: { type: 'boolean', description: 'food 才可能是 true：這張拍的是這家店的招牌菜（參考店名、店家類型與提供的招牌菜）' },
        good: { type: 'boolean', description: '照片清楚、主體明確、適合放在介紹裡' },
      } } } },
  },
};
async function sortPhotos(env, photos, name, hint) {
  const content = [{ type: 'text', text: `這是日本餐廳「${name || ''}」在 Google 地圖上的 ${photos.length} 張照片，依序是第 0 到第 ${photos.length - 1} 張。`
    + (hint ? `這家店的資料：${hint}。` : '') + '請逐張分類，並標出哪幾張是這家店的招牌菜，然後呼叫 sort_photos。' }];
  photos.forEach((p, i) => content.push({ type: 'text', text: `第 ${i} 張：` }, { type: 'image', source: { type: 'base64', media_type: p.ty, data: p.d } }));
  const res = await claude(env, { model: MODEL, max_tokens: 4000, fallbacks: 'default', output_config: { effort: 'low' }, tools: [SORT], tool_choice: { type: 'auto' }, messages: [{ role: 'user', content }] });
  const call = (res.content || []).find(b => b.type === 'tool_use' && b.name === 'sort_photos');
  return { list: call ? call.input.photos : null, usage: res.usage };
}
function pickPhotos(photos, list) {
  const n = PICK.reduce((a, x) => a + x[1], 0);
  const info = photos.map((p, i) => ({ i, kind: 'other', dish: '', sig: false, good: true }));
  (list || []).forEach(x => { if (Number.isInteger(x.i) && info[x.i] && KINDS.includes(x.kind)) info[x.i] = { i: x.i, kind: x.kind, dish: String(x.dish || '').trim(), sig: x.kind === 'food' && x.signature === true, good: x.good !== false }; });
  if (!list) return { idx: photos.map((p, i) => i).slice(0, n), kinds: null };
  const used = new Set(), out = [], cnt = {};
  for (const [kind, want] of PICK) {
    const dishes = new Set();
    // 招牌菜排最前面（第一張就是封面），再來是清楚的照片
    const cands = info.filter(x => x.kind === kind).sort((a, b) => (b.sig && b.good) - (a.sig && a.good) || (b.good - a.good) || (b.sig - a.sig) || (a.i - b.i));
    // 料理先挑不同的菜，不夠再挑重複的
    for (const pass of [0, 1]) for (const x of cands) {
      if ((cnt[kind] || 0) >= want || used.has(x.i)) continue;
      if (kind === 'food' && pass === 0 && x.dish && dishes.has(x.dish)) continue;
      used.add(x.i); dishes.add(x.dish); out.push(x.i); cnt[kind] = (cnt[kind] || 0) + 1;
    }
  }
  // 某一類沒有照片：用剩下清楚的料理照補，再不夠就不補（不放菜單、無關的照片）
  for (const x of info) { if (out.length >= n) break; if (!used.has(x.i) && x.kind === 'food' && x.good) { used.add(x.i); out.push(x.i); cnt.food = (cnt.food || 0) + 1; } }
  return { idx: out, kinds: cnt };
}


// ── YouTube 影片 ──
const YT_RE = /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([\w-]{11})/;
const ytIdOf = u => { const m = String(u || '').match(YT_RE); return m ? m[1] : ''; };
// 用 oEmbed 確認影片真的存在（不用金鑰），順便拿標題；Claude 給的網址一律要過這關
async function ytCheck(list) {
  const out = [], seen = new Set();
  for (const v of list) {
    const id = ytIdOf(v.url || v); if (!id || seen.has(id)) continue; seen.add(id);
    try {
      const r = await fetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + id));
      if (!r.ok) continue;
      const j = await r.json();
      out.push({ url: 'https://www.youtube.com/watch?v=' + id, title: String(v.title || j.title || '').slice(0, 120), channel: String(v.channel || j.author_name || '').slice(0, 60) });
    } catch (e) { }
    if (out.length >= 4) break;
  }
  return out;
}
// 店名去掉分店、括號、空白，拿來比對影片標題
const coreName = n => String(n || '').replace(/[（(][^）)]*[）)]/g, '').replace(/\s+|本店|支店|店$/g, '').trim();
// 比對用：全形半形統一、小寫、拿掉空白與符號
const norm = t => String(t || '').normalize('NFKC').toLowerCase().replace(/[\s・･\-‐－_.,，。、'’"“”!！?？&＆/／|｜()（）\[\]【】「」『』〈〉《》~〜:：]+/g, '');
// 太常見、單獨出現不能代表這家店的字
const GENERIC = new Set(['ラーメン', 'らーめん', '拉麺', '食堂', '寿司', 'すし', '鮨', '居酒屋', '焼肉', 'やきにく', 'カフェ', 'cafe', '本店', '支店', 'そば', 'うどん', '定食', '海鮮', '和食', 'レストラン', 'restaurant', '酒場', 'バー', 'bar', '屋台', '市場', '食事処', 'お食事処', 'うなぎ', 'うなぎの', '熱海', '静岡', '河津', '清水', '東京', '品川', '伊豆', '三保', '日本平']);
function nameTokens(name) {
  const raw = String(name || '').normalize('NFKC').replace(/[（(][^）)]*[）)]/g, ' ');
  const out = new Set();
  const whole = norm(coreName(raw)); if (whole.length >= 2) out.add(whole);
  for (const part of raw.split(/[\s・･/／|｜「」『』【】]+/)) { const t = norm(part).replace(/(本店|支店|店)$/, ''); if (t.length >= 2 && !GENERIC.has(t)) out.add(t); }
  // 再依文字種類切開（例：ラーメンABE's → ラーメン、abes），影片標題常只寫其中一段
  for (const run of raw.toLowerCase().replace(/['’]/g, '').match(/[\u30a0-\u30ffー]+|[\u3040-\u309f]+|[\u4e00-\u9fff々]+|[a-z0-9]+/g) || []) { const t = run.replace(/(本店|支店)$/, ''); if (!GENERIC.has(t) && (t.length >= 3 || (/[\u4e00-\u9fff]/.test(t) && t.length >= 2))) out.add(t); }
  return [...out].filter(t => !GENERIC.has(t) && (t.length >= 3 || /[\u4e00-\u9fff]/.test(t)));
}
// 網站送來的地區是繁體（靜岡市區、東京・品川），YouTube 要用日文地名
const jpArea = a => String(a || '').replace(/靜/g, '静').replace(/・.*$/, '').replace(/市區$/, '').trim();
async function ytQuery(env, q) {
  if (env.AIQ) {
    const k = 'y:' + today(), n = +(await env.AIQ.get(k)) || 0, L = +env.DAILY_YOUTUBE || 90;
    if (n >= L) return null;
    await env.AIQ.put(k, String(n + 1), { expirationTtl: 3 * 86400 }).catch(() => { });
  }
  const u = 'https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=15&regionCode=JP&relevanceLanguage=ja&q=' + encodeURIComponent(q) + '&key=' + env.YOUTUBE_KEY;
  const r = await fetch(u); if (!r.ok) return null;
  const j = await r.json().catch(() => ({}));
  return (j.items || []).filter(it => it.id && it.id.videoId).map(it => ({ url: 'https://www.youtube.com/watch?v=' + it.id.videoId, title: it.snippet.title, channel: it.snippet.channelTitle, d: it.snippet.description || '' }));
}
async function ytApi(env, name, area) {
  if (!env.YOUTUBE_KEY) return null;
  const toks = nameTokens(name), ar = jpArea(area);
  const hit = v => { const t = norm(v.title + ' ' + v.d + ' ' + v.channel); return toks.some(k => t.includes(k)); };
  const seen = new Set(), got = [];
  // 先搜「店名＋地名」，沒有符合的再只搜店名（多用一次額度）
  for (const q of [[name, ar].filter(Boolean).join(' '), ar ? name : null].filter(Boolean)) {
    const items = await ytQuery(env, q); if (!items) break;
    for (const v of items) if (!seen.has(v.url) && hit(v)) { seen.add(v.url); got.push(v); }
    if (got.length) break;
  }
  return got.slice(0, 4).map(({ url, title, channel }) => ({ url, title, channel }));
}
const SUBV = {
  name: 'submit_videos', description: '回傳找到的 YouTube 影片網址', strict: true,
  input_schema: { type: 'object', additionalProperties: false, required: ['videos'], properties: { videos: { type: 'array', items: { type: 'string' } } } },
};
async function ytClaude(env, name, area) {
  const base = { model: MODEL, max_tokens: 4000, fallbacks: 'default', output_config: { effort: 'low' },
    system: '幫台灣旅客找介紹某家日本餐廳的 YouTube 影片（探店、美食 Vlog、電視節目）。用 web_search 找，最後一定要呼叫 submit_videos，只放真的找到的 YouTube 網址，最多 4 個，找不到就空陣列。',
    tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 3 }, SUBV], tool_choice: { type: 'auto' } };
  const messages = [{ role: 'user', content: `店名：${name}\n地區：${area || '日本'}` }];
  for (let i = 0; i < 4; i++) {
    const res = await claude(env, { ...base, messages });
    const call = (res.content || []).find(b => b.type === 'tool_use' && b.name === 'submit_videos');
    if (call) return call.input.videos || [];
    messages.push({ role: 'assistant', content: res.content });
    if (res.stop_reason === 'pause_turn') continue;
    messages.push({ role: 'user', content: '請用 submit_videos 回傳。' });
  }
  return [];
}
async function findVideos(env, name, area, fromClaude) {
  const api = await ytApi(env, name, area).catch(() => null);
  if (api && api.length) return { list: api, via: 'youtube' };
  let list = await ytCheck(fromClaude || []);
  // 查店家資料時 Claude 的搜尋次數多半花在營業時間上，沒順便找到影片就另外專門找一次
  if (!list.length && env.ANTHROPIC_API_KEY) list = await ytCheck(await ytClaude(env, name, area).catch(() => []));
  return { list, via: env.YOUTUBE_KEY ? 'claude（YouTube 搜尋沒找到）' : 'claude' };
}
// Google 的事實蓋過 Claude 查到的同一欄
const EMPTY_SESS = { hours: '', last_order: '', price: '', menu: '', reservation: '' };
function merge(c, g) {
  const s = c ? { ...c, lunch: { ...EMPTY_SESS, ...c.lunch }, dinner: { ...EMPTY_SESS, ...c.dinner } }
    : { found: true, name: '', cuisine: '', address: '', lat: null, lng: null, meals: [], hours: '', closed: [], closed_irregular: false,
      lunch: { ...EMPTY_SESS }, dinner: { ...EMPTY_SESS }, reservation_kind: '', reservation_how: '', price: '', google_rating: null, tabelog: null,
      intro: '', caveats: '', sources: [], videos: [] };
  if (!g || !g.found) return s;
  s.found = true;
  if (g.name) s.name = g.name;
  if (g.address) s.address = g.address;
  if (g.lat != null) { s.lat = g.lat; s.lng = g.lng; }
  if (g.rating != null) s.google_rating = g.rating;
  if (g.hasHours) {
    s.closed = g.closed; s.hours = g.hours;
    s.lunch.hours = g.lunch; s.dinner.hours = g.dinner;
  }
  if (g.meals.length) s.meals = g.meals;
  if (!s.price && g.price) s.price = g.price;
  if (!s.cuisine && g.type) s.cuisine = g.type;
  const cav = [];
  if (g.closedForGood) cav.push('Google 地圖顯示這家店已經歇業');
  if (!g.hasHours) cav.push('Google 地圖上沒有營業時間');
  if (g.hoursNote) cav.push(g.hoursNote);
  if (s.caveats) cav.push(s.caveats);
  s.caveats = cav.join('。');
  if (g.mapsUrl) s.sources = [g.mapsUrl, ...(s.sources || [])].slice(0, 5);
  s.google_maps_url = g.mapsUrl;
  s.photos = g.photos || [];
  s.photo_by = g.photoBy || [];
  s.photo_kinds = g.photoKinds || null;
  return s;
}

// 打開 Worker 網址（GET）時顯示這個月用了多少（只有次數，沒有其他資料）
/* ---------- 大眾運輸路線（Routes API computeRoutes，travelMode TRANSIT；變更（二百三十六）） ---------- */
// 2027 年 2 月的時刻表現在查不到，所以用「接下來最近的同星期幾、同時刻」去查（至少 2 小時後），轉乘方式與大約時間可參考。
function nextDep(dow, hm) {
  const [h, mi] = String(hm || '12:00').split(':').map(Number), now = Date.now();
  for (let i = 0; i < 9; i++) {
    const j = new Date(now + 9 * 3600e3 + i * 86400e3); // 日本時間的日期
    if (j.getUTCDay() !== ((+dow % 7) + 7) % 7) continue;
    const t = Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), j.getUTCDate(), (h || 0) - 9, mi || 0);
    if (t > now + 2 * 3600e3) return new Date(t).toISOString();
  }
  return new Date(now + 7 * 86400e3).toISOString();
}
function decPoly(str) { // Google encoded polyline → [[lat,lng],…]
  const out = []; let i = 0, lat = 0, lng = 0;
  while (i < str.length) {
    for (const k of [0, 1]) { let b, sh = 0, r = 0; do { b = str.charCodeAt(i++) - 63; r |= (b & 31) << sh; sh += 5; } while (b >= 32 && i < str.length); const d = (r & 1) ? ~(r >> 1) : (r >> 1); if (k) lng += d; else lat += d; }
    out.push([+(lat / 1e5).toFixed(5), +(lng / 1e5).toFixed(5)]);
  }
  if (out.length > 90) { const st = Math.ceil(out.length / 90); return out.filter((x, j) => j % st === 0 || j === out.length - 1); }
  return out;
}
const secs = v => Math.round(parseFloat(String(v || '0').replace('s', '')) || 0);
async function transit(env, o, d, dow, hm) {
  const ok = a => Array.isArray(a) && a.length === 2 && a.every(x => Number.isFinite(+x)) && Math.abs(+a[0]) < 90 && Math.abs(+a[1]) < 180;
  if (!ok(o) || !ok(d)) throw { status: 400, msg: '起點或終點座標不對' };
  if (!env.GOOGLE_PLACES_KEY) throw { status: 500, msg: '後端還沒設 Google 金鑰' };
  if (!env.AIQ) throw { status: 500, msg: '後端沒綁 KV（AIQ），為了不超出免費額度不查 Google' };
  const f = x => (+x).toFixed(4), hmS = /^\d{1,2}:\d{2}$/.test(hm || '') ? hm : '12:00', dw = Number.isInteger(+dow) ? +dow : 1;
  const ck = `rt:${f(o[0])},${f(o[1])}|${f(d[0])},${f(d[1])}|${dw}|${hmS}`;
  const hit = await env.AIQ.get(ck); if (hit) { try { return { ...JSON.parse(hit), cached: 1 }; } catch (e) { } }
  if (!(await gTake(env, 'rt', 1))) return { none: 1, why: `這個月的大眾運輸查詢額度用完了（每月上限 ${+env.MONTHLY_ROUTES || 1000} 次，Cloudflare 變數 MONTHLY_ROUTES）` };
  const r = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': env.GOOGLE_PLACES_KEY,
      'X-Goog-FieldMask': 'routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline,routes.legs.steps.travelMode,routes.legs.steps.staticDuration,routes.legs.steps.transitDetails.transitLine.name,routes.legs.steps.transitDetails.transitLine.nameShort,routes.legs.steps.transitDetails.stopDetails.departureStop.name,routes.legs.steps.transitDetails.stopDetails.arrivalStop.name' },
    body: JSON.stringify({ origin: { location: { latLng: { latitude: +o[0], longitude: +o[1] } } }, destination: { location: { latLng: { latitude: +d[0], longitude: +d[1] } } },
      travelMode: 'TRANSIT', departureTime: nextDep(dw, hmS), languageCode: 'ja', computeAlternativeRoutes: false })
  });
  if (!r.ok) { const why = r.status === 403 ? 'Google 拒絕（403：金鑰沒有開 Routes API，或帳單有問題）' : r.status === 429 ? 'Google 回 429（Routes API 的配額用完）' : 'Google 回 ' + r.status; return { none: 1, why }; }
  const j = await r.json().catch(() => ({})), R = j.routes && j.routes[0];
  if (!R) { const v = { none: 1, why: 'Google 查不到大眾運輸路線' }; await env.AIQ.put(ck, JSON.stringify(v), { expirationTtl: 30 * 86400 }).catch(() => { }); return v; }
  const steps = (R.legs || []).flatMap(l => l.steps || []), tr = steps.filter(s => s.travelMode === 'TRANSIT');
  const v = { min: Math.max(1, Math.round(secs(R.duration) / 60)), m: R.distanceMeters || 0, transfers: Math.max(0, tr.length - 1),
    walk: Math.round(steps.filter(s => s.travelMode === 'WALK').reduce((a, s) => a + secs(s.staticDuration), 0) / 60),
    lines: tr.map(s => { const t = s.transitDetails || {}, L = t.transitLine || {}, sd = t.stopDetails || {}; return [L.nameShort || L.name || '', (sd.departureStop || {}).name || '', (sd.arrivalStop || {}).name || ''].map(x => String(x).slice(0, 40)); }).slice(0, 6),
    g: R.polyline && R.polyline.encodedPolyline ? decPoly(R.polyline.encodedPolyline) : null };
  await env.AIQ.put(ck, JSON.stringify(v), { expirationTtl: 60 * 86400 }).catch(() => { });
  return v;
}
async function usage(env) {
  if (!env.AIQ) return null;
  const m = month(), g = k => env.AIQ.get(k).then(x => +x || 0);
  const [all, ts, pd, ph, rt] = await Promise.all([g(`am:${m}`), g(`g:${m}:ts`), g(`g:${m}:pd`), g(`g:${m}:ph`), g(`g:${m}:rt`)]);
  return { month: m, 查詢次數: all + ' / ' + (+env.MONTHLY_ALL || 500), Google店家: pd + ' / ' + (+env.MONTHLY_GOOGLE || 500), Google搜尋: ts + ' / ' + (+env.MONTHLY_GOOGLE || 500), Google照片: ph + ' / ' + (+env.MONTHLY_PHOTOS || 900), Google大眾運輸: rt + ' / ' + (+env.MONTHLY_ROUTES || 1000) };
}
async function bump(env, uid) {
  if (!env.AIQ) return null;
  const m = month(), ku = `um:${m}:${uid}`, ka = `am:${m}`;
  const [nu, na] = await Promise.all([env.AIQ.get(ku), env.AIQ.get(ka)]).then(a => a.map(x => +x || 0));
  const LU = +env.MONTHLY_USER || 250, LA = +env.MONTHLY_ALL || 500;
  if (nu >= LU) throw { status: 429, msg: `你這個月已經查了 ${nu} 次（每人每月上限 ${LU} 次），下個月 1 日再試` };
  if (na >= LA) throw { status: 429, msg: `大家這個月已經查了 ${na} 次（每月上限 ${LA} 次），下個月 1 日再試` };
  const opt = { expirationTtl: 40 * 86400 };
  await Promise.all([env.AIQ.put(ku, String(nu + 1), opt), env.AIQ.put(ka, String(na + 1), opt)]).catch(() => { });
  return { user: nu + 1, userMax: LU };
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const allow = (env.ALLOW_ORIGIN || 'https://jerry940080.github.io').split(',').map(s => s.trim());
    const cors = allow.includes(origin) ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {};
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '86400' } });
    // 只展開 Google 地圖短網址、讀出店名與座標（新增店家前先檢查名單上有沒有重複用）：不呼叫任何付費 API、不算查詢次數
    if (req.method === 'GET' && cors['Access-Control-Allow-Origin']) {
      const ru = new URL(req.url).searchParams.get('resolve') || '';
      if (ru) {
        if (!/^https:\/\/(maps\.app\.goo\.gl|goo\.gl|g\.co)\//.test(ru)) return json({ error: '只接受 Google 地圖短網址' }, 400, cors);
        const p = await gParseUrl(ru.slice(0, 600)).catch(() => ({}));
        return json({ ok: true, resolved: true, name: p.name || '', lat: p.lat, lng: p.lng, url: /^https:\/\/[^\s"<>]+$/.test(p.url || '') ? p.url : '' }, 200, cors);
      }
    }
    if (req.method !== 'POST') return json({ ok: true, hint: '行程網站「查店家資料」的後端，正常運作中', google: !!env.GOOGLE_PLACES_KEY, kv: !!env.AIQ, youtube: !!env.YOUTUBE_KEY, resolve: true, used: await usage(env) }, 200, cors);
    if (!cors['Access-Control-Allow-Origin']) return json({ error: '不允許的來源' }, 403);
    if (!env.ANTHROPIC_API_KEY && !env.GOOGLE_PLACES_KEY) return json({ error: '後端還沒設定金鑰' }, 500, cors);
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
      if (q.only === 'transit') { // 大眾運輸路線：不算「查店家資料」的次數，另外有每月上限＋KV 共用快取
        const v = await transit(env, q.o, q.d, q.dow, q.hm);
        return json({ ok: true, ...v }, 200, cors);
      }
      const clip = (s, n) => String(s || '').slice(0, n);
      const qq = { q: clip(q.q, 120), url: clip(q.url, 600), area: clip(q.area, 120), when: clip(q.when, 60), photos: q.photos !== false, lat: Number.isFinite(+q.lat) && q.lat !== null && q.lat !== '' ? +q.lat : null, lng: Number.isFinite(+q.lng) && q.lng !== null && q.lng !== '' ? +q.lng : null, noVideoSearch: !!env.YOUTUBE_KEY || q.videos === false };
      if (!qq.q && !qq.url) throw { status: 400, msg: '要有店名或 Google 地圖連結' };
      const quota = await bump(env, uid);
      if (q.only === 'videos') { // 只找影片（編輯面板的「🔍 幫我找影片」）：不查 Google Places、不整理店家資料
        if (!qq.q) throw { status: 400, msg: '要有店名' };
        const fv = await findVideos(env, qq.q, qq.area, null);
        return json({ ok: true, videos: fv.list, via: fv.via, quota }, 200, cors);
      }
      if (q.only === 'photos') { // 只補照片（網站「📷 補照片」）：Google 找店、抓照片、Claude 分類挑最多 10 張；不整理店家資料、不找影片
        const g2 = await google(env, { ...qq, photos: true }).catch(() => ({ skip: 'Google 查詢失敗' }));
        if (!g2 || !g2.found) throw { status: 502, msg: (g2 && g2.skip) || '查不到這家店' };
        const cand2 = g2.photos || [];
        if (!cand2.length) return json({ ok: true, photos: [], why: g2.photoWhy || '', name: g2.name, quota, gquota: await gLeft(env) }, 200, cors);
        const so2 = env.ANTHROPIC_API_KEY && cand2.length > 1 ? await sortPhotos(env, cand2, g2.name, g2.type ? '類型 ' + g2.type : '').catch(() => null) : null;
        const pk2 = pickPhotos(cand2, so2 && so2.list);
        return json({ ok: true, name: g2.name, photos: pk2.idx.map(i => 'data:' + cand2[i].ty + ';base64,' + cand2[i].d), photoBy: [...new Set(pk2.idx.flatMap(i => cand2[i].by))], photoKinds: pk2.kinds, quota, gquota: await gLeft(env) }, 200, cors);
      }
      let g = null;
      try { g = await google(env, qq); } catch (e) { g = { skip: 'Google 查詢失敗' }; }
      let c = null, cErr = '', usage = null, model = '';
      const cand = g && g.found ? g.photos : [];
      const lk = env.ANTHROPIC_API_KEY ? await lookup(env, qq, g).then(v => ({ v }), e => ({ e })) : null;
      // 照片分類放在查店家資料之後，才能把查到的招牌菜告訴 Claude（封面要用招牌菜）
      const sh = lk && lk.v ? lk.v.shop : null;
      const hint = [g && g.type && '類型 ' + g.type, sh && sh.cuisine && '料理 ' + sh.cuisine, sh && [sh.lunch && sh.lunch.menu, sh.dinner && sh.dinner.menu].filter(Boolean).join('、') && '招牌菜 ' + [sh.lunch.menu, sh.dinner.menu].filter(Boolean).join('、')].filter(Boolean).join('／');
      const so = env.ANTHROPIC_API_KEY && cand.length > 1 ? await sortPhotos(env, cand, g.name, hint).catch(() => null) : null;
      if (lk && lk.v) { c = lk.v.shop; usage = lk.v.usage; model = lk.v.model; }
      else if (lk && lk.e) { if (!(g && g.found)) throw lk.e; cErr = lk.e.msg || 'Claude 沒有回應'; }
      if (cand.length) {
        const pk = pickPhotos(cand, so && so.list);
        g.photos = pk.idx.map(i => 'data:' + cand[i].ty + ';base64,' + cand[i].d);
        g.photoBy = [...new Set(pk.idx.flatMap(i => cand[i].by))];
        g.photoKinds = pk.kinds;
        if (usage && so && so.usage) { usage.input_tokens += so.usage.input_tokens || 0; usage.output_tokens += so.usage.output_tokens || 0; }
      }
      if (!c && !(g && g.found)) throw { status: 502, msg: (g && g.skip) || '查不到這家店' };
      const shop = merge(c, g);
      if (q.videos !== false) {
        const fv = await findVideos(env, shop.name || qq.q, qq.area, env.YOUTUBE_KEY ? null : (c && c.videos) || []).catch(() => ({ list: [], via: '' }));
        shop.videos = fv.list; shop.videos_via = fv.via;
      } else shop.videos = [];
      return json({ ok: true, shop, usage, model, quota, google: g && g.found ? true : false, googleSkip: g && g.skip || '', claudeErr: cErr, gquota: await gLeft(env) }, 200, cors);
    } catch (e) {
      return json({ error: e.msg || String(e.message || e) }, e.status || 500, cors);
    }
  },
};
