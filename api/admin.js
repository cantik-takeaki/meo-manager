import {diffBaseline as compareBaseline,alertSignature,BASELINE_VERSION} from '../lib/gbp-baseline.js';
import { originalComment } from '../lib/review-routing.js';
import { requireStaff } from './_auth.js';
import { rankSummary, compareRanks, compareRankEntries, isDemo, jstMonth, previousMonth } from './_metric_integrity.js';
// api/admin.js — 店舗登録・順位入力（統合）
import { kvGet, kvSet, kvDel, kvIncrBy, kvCompareSet, kvGetMany } from './_kv.js';
import { getMasterInfo, getMasterToken, getAccessToken } from './_tokens.js';
import { shindanOne, fetchPerf } from './_shindan.js';
import { classifyReview, findAffirm, findUnsupported, findEffectClaims, findRebuttal, REPLY_RULE } from './_review_safety.js';
import { makeControlTest, unavailableCard, pushReviewAlerts, pushTest, lineTarget, formatBubble, nextPending, moveToEnd, withNext, listText, LINE_TO_KEY, LINE_TOKEN_KEY, PENDING_PREFIX } from './_review_line.js';

function parseCookies(req) {
  const c = {};
  (req.headers.cookie || '').split(';').forEach(s => {
    const [k, ...v] = s.trim().split('=');
    if(k){try{c[k.trim()]=decodeURIComponent(v.join('='));}catch{}}
  });
  return c;
}

function generateId() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

function generatePassword() {
  const chars = 'abcdefghijkmnpqrstuvwxyz23456789';
  return Array.from({length: 8}, () => chars[Math.floor(Math.random() * chars.length)]).join('');
}

// 店名の照合用正規化（fetch-rank/cron-rank共通）
const _normName = (s) => String(s || '').replace(/\s|　|・|（.*?）|\(.*?\)/g, '').toLowerCase();

// ── 改ざん検知の照合（cron-tamper用・store-settings.jsと同一ロジック） ──
const _fmtGbpT = (t) => {
  // Google の TimeOfDay は protobuf の既定値を省略するため、0時は {} で返る。
  // 旧実装は `t.hours != null` で弾いて空文字にしていた＝「0:00-3:00」が「-3:00」になり
  // 改ざん検知が毎回この差分を報告していた（実データは変わっていない）。2026-08-30 修正。
  if (typeof t === 'string') return t.length === 4 ? `${parseInt(t.slice(0, 2), 10)}:${t.slice(2)}` : t;
  if (t && typeof t === 'object') return `${t.hours || 0}:${String(t.minutes || 0).padStart(2, '0')}`;
  return '';
};
async function fetchCurrentGbpInfo(locationName, token) {
  const locPart = String(locationName).match(/locations\/[^/]+/)?.[0];
  if (!locPart) return { error: 'no_location' };
  const r = await fetch(`https://mybusinessbusinessinformation.googleapis.com/v1/${locPart}?readMask=title,phoneNumbers,storefrontAddress,categories,websiteUri,regularHours`, { headers: { Authorization: `Bearer ${token}` } });
  const d = await r.json();
  if (d.error) return { error: d.error.status || d.error.message || 'api_error' };
  const addr = d.storefrontAddress ? [...(d.storefrontAddress.addressLines || []), d.storefrontAddress.locality, d.storefrontAddress.administrativeArea, d.storefrontAddress.postalCode].filter(Boolean).join(' ') : '';
  const hoursStr = (d.regularHours?.periods || []).map(p => `${p.openDay || ''} ${_fmtGbpT(p.openTime)}-${_fmtGbpT(p.closeTime)}`).join(' ');
  return { current: { title: d.title || '', phone: d.phoneNumbers?.primaryPhone || '', address: addr, category: d.categories?.primaryCategory?.displayName || '', url: d.websiteUri || '', hours: hoursStr } };
}
const diffGbpBaseline=compareBaseline;

// ── 順位取得プロバイダ（既定=SerpApi無料枠 / env RANK_PROVIDER=dataforseo で有料の高精度に差替え） ──
// 戻り値: { list:[{title,position,rating,reviews,place_id}], error } — 呼び出し側はlistを店名照合して順位を出す。
// ll = 店舗の実座標（"lat,lng"）。SerpApiのgoogle_localは地点文字列(location)、DataForSEOは座標で計測でき精度が高い。
async function fetchLocalResults(keyword, { location, ll } = {}) {
  const provider = (process.env.RANK_PROVIDER || 'serpapi').toLowerCase();
  if (provider === 'dataforseo' && (process.env.DATAFORSEO_B64 || (process.env.DATAFORSEO_LOGIN && process.env.DATAFORSEO_PASSWORD))) {
    // DataForSEO（有料・座標指定で高精度）。envに認証情報がある時のみ通る＝未設定なら絶対に走らない。
    // 認証は DATAFORSEO_B64（login:password のBase64・取り違え防止）優先。無ければ LOGIN/PASSWORD から生成。前後空白は除去。
    try {
      const auth = (process.env.DATAFORSEO_B64 || '').trim()
        || Buffer.from(`${(process.env.DATAFORSEO_LOGIN || '').trim()}:${(process.env.DATAFORSEO_PASSWORD || '').trim()}`).toString('base64');
      const task = { language_code: 'ja', keyword, device: 'mobile', os: 'android' };
      if (ll) task.location_coordinate = ll.replace(/@|z$/g, ''); // "lat,lng,zoom"可 → DataForSEOは "lat,lng,zoom"
      else task.location_name = location || 'Japan';
      const r = await fetch('https://api.dataforseo.com/v3/serp/google/maps/live/advanced', {
        method: 'POST', headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
        body: JSON.stringify([task]),
      });
      const d = await r.json();
      const t0 = d?.tasks?.[0];
      const items = t0?.result?.[0]?.items || [];
      const list = items.filter(x => x.type === 'maps_search').map((x, i) => ({
        title: x.title, position: x.rank_absolute || (i + 1), rating: x.rating?.value || null, reviews: x.rating?.votes_count || null, place_id: x.place_id || '',
      }));
      const _dbg = { http: r.status, sc: d?.status_code, sm: d?.status_message, tsc: t0?.status_code, tsm: t0?.status_message, cost: d?.cost, resCount: (t0?.result || []).length, itemsCount: items.length, itemTypes: [...new Set(items.map(x => x.type))].slice(0, 6), sent: ll ? ('coord:' + ll.replace(/@|z$/g, '')) : ('name:' + (location || 'Japan')) };
      // 認証(401/40100)やタスクエラーを"成功0件"と誤認しない。無課金(cost0)のエラーは calls:0（使用数を増やさない）。
      if (!list.length) {
        const httpBad = r.status >= 400, topBad = (d?.status_code || 0) >= 40000, taskBad = (t0?.status_code || 0) >= 40000;
        if (httpBad || topBad || taskBad) {
          const msg = t0?.status_message || d?.status_message || ('HTTP ' + r.status);
          return { error: msg, calls: (d?.cost || 0) > 0 ? 1 : 0, _dbg };
        }
      }
      return { list, calls: 1, _dbg };
    } catch (e) { return { error: e.message, calls: 1, _dbg: { ex: e.message } }; }
  }
  // 既定: SerpApi（無料枠）。
  //  ・ll(座標)あり → google_maps エンジンで"その正確な地点"から計測（店舗の実所在地・新宿駅など任意地点に対応）
  //  ・ll なし     → google_local で地点文字列(市区の中心)から計測
  // calls = 実際に投げたSerpApiリクエスト数（再試行で2回になり得る）。呼び出し側はこの数で枠を加算し過少計上を防ぐ。
  const SERPAPI_KEY = process.env.SERPAPI_KEY;
  if (!SERPAPI_KEY) return { error: 'SERPAPI_KEY未設定', calls: 0 };
  let calls = 0;
  const parseList = (data) => (data.local_results || []).map((item, i) => ({
    position: item.position || (i + 1), title: item.title, rating: item.rating || null, reviews: item.reviews || null, place_id: item.place_id || '',
  }));
  // 座標指定（google_maps）: "lat,lng[,zoom]" → SerpApi形式 "@lat,lng,zoomz"
  const callMaps = async (coord) => {
    calls++;
    const p = String(coord).replace(/^@/, '').split(',');
    const zoom = String(p[2] || '14').replace(/z$/i, '').trim() || '14';
    const llParam = `@${String(p[0]).trim()},${String(p[1]).trim()},${zoom}z`;
    const params = new URLSearchParams({ engine: 'google_maps', type: 'search', q: keyword, ll: llParam, hl: 'ja', gl: 'jp', api_key: SERPAPI_KEY });
    const r = await fetch(`https://serpapi.com/search.json?${params.toString()}`);
    return r.json();
  };
  // 地点文字列（google_local）
  const callLocal = async (loc) => {
    calls++;
    const params = new URLSearchParams({ engine: 'google_local', q: keyword, hl: 'ja', gl: 'jp', api_key: SERPAPI_KEY });
    if (loc) params.set('location', loc);
    const r = await fetch(`https://serpapi.com/search.json?${params.toString()}`);
    return r.json();
  };
  let data;
  if (ll && /,/.test(String(ll))) {
    data = await callMaps(ll);
    if (data.error && location) data = await callLocal(location); // 座標で取れなければ地点文字列にフォールバック
  } else {
    data = await callLocal(location);
    if (data.error && /location/i.test(data.error) && location) data = await callLocal(''); // 不正地点はKWの地域語頼みで再試行
  }
  if (data.error) return { error: data.error, calls };
  return { list: parseList(data), calls };
}

// 地名→座標（無料・OpenStreetMap Nominatim）。KVキャッシュで再取得を抑制。Nominatim規約に従いUAを明示。
async function geocodeQuery(q) {
  const query = String(q || '').trim();
  if (!query) return null;
  // 既に "lat,lng" 形式ならそのまま座標として扱う（地図クリック等で座標直指定された場合）
  const m = query.match(/^\s*(-?\d{1,2}\.\d+)\s*,\s*(\d{2,3}\.\d+)\s*$/);
  if (m) return { lat: Number(m[1]), lng: Number(m[2]), label: query };
  const cacheKey = `geocode_${query}`;
  const cached = await kvGet(cacheKey);
  if (cached) return cached;
  try {
    const params = new URLSearchParams({ q: query, format: 'json', limit: '1', countrycodes: 'jp', 'accept-language': 'ja' });
    const r = await fetch(`https://nominatim.openstreetmap.org/search?${params.toString()}`, {
      headers: { 'User-Agent': 'rakuraku-meo/1.0 (https://meo.cantik.co.jp; cantik.co.jp)' },
    });
    const d = await r.json();
    if (!Array.isArray(d) || !d.length) return null;
    const out = { lat: Number(d[0].lat), lng: Number(d[0].lon), label: d[0].display_name || query };
    if (Number.isFinite(out.lat) && Number.isFinite(out.lng)) { await kvSet(cacheKey, out); return out; }
    return null;
  } catch (e) { return null; }
}
// 地名→複数候補（無料・Nominatim）。ユーザーが正しい地点を選べるよう候補配列を返す＝「必ず検索できる」を担保。
async function geocodeCandidates(q, limit = 5) {
  const query = String(q || '').trim();
  if (!query) return [];
  const m = query.match(/^\s*(-?\d{1,2}\.\d+)\s*,\s*(\d{2,3}\.\d+)\s*$/);
  if (m) return [{ lat: Number(m[1]), lng: Number(m[2]), label: `座標 ${m[1]}, ${m[2]}` }];
  try {
    const params = new URLSearchParams({ q: query, format: 'json', limit: String(limit), countrycodes: 'jp', 'accept-language': 'ja' });
    const r = await fetch(`https://nominatim.openstreetmap.org/search?${params.toString()}`, { headers: { 'User-Agent': 'rakuraku-meo/1.0 (https://meo.cantik.co.jp; cantik.co.jp)' } });
    const d = await r.json();
    if (!Array.isArray(d)) return [];
    return d.map(x => ({ lat: Number(x.lat), lng: Number(x.lon), label: x.display_name || query })).filter(x => Number.isFinite(x.lat) && Number.isFinite(x.lng));
  } catch (e) { return []; }
}

// 競合の自動登録（追加APIコストなし・順位を測ったときのSERP上位からそのまま拾う）
// なぜ要るか：2026-10-21時点で19店すべて競合が0件だった＝comp_historyの仕組みが空回りしていた。
//   競合が入っていないと「誰に負けているか」「口コミと写真をあとどれだけ足せば並ぶか」が出ない。
// 入れ方：上位5店のうち自店を除いたものを、その店の競合として一度だけ自動登録する。
//   手で登録した競合がある店には触らない（社長・担当が決めた並びを上書きしない）。
async function autoRegisterCompetitors(storeId, selfName, list) {
  try {
    if (!storeId || !Array.isArray(list) || !list.length) return null;
    const existing = await kvGet(`competitors_${storeId}`) || [];
    if (existing.length) return null;                 // 既にあるなら触らない
    const target = _normName(selfName);
    const picked = [];
    for (const [i, item] of list.entries()) {
      if (picked.length >= 5) break;
      const t = _normName(item.title);
      if (!t) continue;
      if (target && (t.includes(target) || target.includes(t))) continue;   // 自店は除く
      picked.push({
        id: `auto_${Date.now()}_${i}`,
        name: item.title,
        placeId: item.place_id || '',
        rating: item.rating ?? null,
        reviews: item.reviews ?? null,
        compare: true,
        source: 'auto',                                // 自動で入れた印。手動登録と区別する
        addedAt: new Date().toISOString(),
        firstRank: item.position || (i + 1),
      });
    }
    if (!picked.length) return null;
    await kvSet(`competitors_${storeId}`, picked);
    return picked;
  } catch (e) { return null; }                         // 失敗で順位計測本体を落とさない
}

// SERP結果から登録済み競合の順位を照合してcomp_historyへ記録（fetch-rank/cron-rank共通・追加APIコストなし）
async function recordCompRanks(storeId, keyword, selfRank, list, selfName = '') {
  try {
    let registered = (await kvGet(`competitors_${storeId}`) || []).filter(c => c.compare !== false);
    if (!registered.length) {
      // 競合が1件も無い店は、このSERPの上位5店をそのまま競合として入れてから記録に進む（追加コストなし）
      const added = await autoRegisterCompetitors(storeId, selfName, list);
      registered = (added || []).filter(c => c.compare !== false);
      if (!registered.length) return null;
    }
    const comps = registered.map(c => {
      let cRank = null, cMatched = null, cRating = null, cReviews = null;
      const cnPlace = String(c.placeId || '').trim();
      const cn = _normName(c.name);
      list.forEach((item, i) => {
        if (cRank) return;
        if (cnPlace && item.place_id && item.place_id === cnPlace) { cRank = item.position || (i + 1); cMatched = item.title; cRating = item.rating; cReviews = item.reviews; return; }
        const t = _normName(item.title);
        if (cn && t && (t.includes(cn) || cn.includes(t))) { cRank = item.position || (i + 1); cMatched = item.title; cRating = item.rating; cReviews = item.reviews; }
      });
      return { id: c.id, name: c.name, rank: cRank, matched: cMatched, rating: cRating, reviews: cReviews };
    });
    const histKey = `comp_history_${storeId}`;
    const hist = await kvGet(histKey) || [];
    const date = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10); // JST日付
    // 順位に加え、同じSERPから取れる評価・口コミ数も記録（追加APIコストなし）
    const entry = { date, keyword, self: selfRank, comps: comps.map(c => ({ id: c.id, rank: c.rank, rating: c.rating, reviews: c.reviews })) };
    const dup = hist.findIndex(h => h.date === date && h.keyword === keyword);
    if (dup >= 0) hist[dup] = entry; else hist.push(entry);
    while (hist.length > 800) hist.shift();
    await kvSet(histKey, hist);
    return comps;
  } catch (e) { return null; } // 競合記録の失敗で本体を落とさない
}

// メール送信（Resend・無料枠）。RESEND_API_KEY未設定なら false（＝送信スキップ・KV保存は継続）。
async function sendMail(to, subject, html) {
  const key = process.env.RESEND_API_KEY;
  if (!key || !to) return false;
  const from = process.env.RESEND_FROM || 'ラクラクMEO <onboarding@resend.dev>';
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to, subject, html }),
    });
    return r.ok;
  } catch (e) { return false; }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const { action } = req.query;
  const KPI_ZERO = { scan: 0, rate: 0, survey: 0, ai: 0, click: 0, line: 0, lowfb: 0, rateSum: 0, rateCount: 0 };

  // 既定のアンケート設定（店舗未設定時のフォールバック）
  const DEFAULT_SURVEY = {
    title: '本日はありがとうございました',
    intro: 'よろしければ、ご感想をお聞かせください。30秒で終わります。',
    ratingQuestion: '本日の満足度はいかがでしたか？',
    lowHeading: 'もう少し詳しくお聞かせください',
    feedbackEmail: '',
    completionMsg: '貴重なご意見をいただき、ありがとうございました。',
    lowMsg: '貴重なご意見をありがとうございます。いただいたお声は改善に活かします。差し支えなければ、もう少し詳しくお聞かせください。',
    goodPoints: ['スタッフが丁寧', '雰囲気が良い', 'また来たい', '説明が分かりやすい', '清潔感がある', '対応が早い', 'コスパが良い', 'おすすめしたい'],
    lowThreshold: 4,   // この評価未満は「店内フィードバック」へ分岐（4 = ★1〜3が分岐）
    gateMode: 'branch', // 'branch'=満足度で分岐 / 'all'=全員Google誘導（コンプライアンス安全）
    qrEnabled: true,   // 口コミ受付ON/OFF（OFFで顧客ページが停止表示）
    qrToken: '',       // QR再発行トークン（空=未再発行。再発行するとURLの t= と一致しない旧QRを無効化）
    googleUrl: '',
    lineUrl: '',
  };

  // ── 口コミ獲得KPI 計測（公開・認証不要） ──
  // review.html（お客さん向けQRページ）から段階ごとにカウント。store単位のカウンタのみ。
  if (action === 'kpi-track' && req.method === 'POST') {
    const { storeId, event, value } = req.body || {};
    const valid = ['scan', 'rate', 'survey', 'ai', 'click', 'line', 'lowfb'];
    if (!storeId || !valid.includes(event)) return res.status(400).json({ error: 'storeId・event必須' });
    const ym = new Date().toISOString().slice(0, 7);
    const key = `kpi_${storeId}_${ym}`;
    const cur = { ...KPI_ZERO, ...(await kvGet(key) || {}) };
    cur[event] = (cur[event] || 0) + 1;
    // rate（満足度）は平均算出のため合計と件数も貯める
    if (event === 'rate') {
      const v = parseInt(value, 10);
      if (v >= 1 && v <= 5) { cur.rateSum = (cur.rateSum || 0) + v; cur.rateCount = (cur.rateCount || 0) + 1; }
    }
    await kvSet(key, cur);
    return res.json({ success: true });
  }

  // ── アンケート設定 取得（公開・review.htmlがお客さんのブラウザから読む） ──
  if (action === 'survey-public' && req.method === 'GET') {
    const { storeId } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const s = await kvGet(`survey_${storeId}`);
    const merged = { ...DEFAULT_SURVEY, ...(s || {}) };
    // Google口コミURLが未設定なら、GBP連携済みの管理店に限りGoogle API(metadata.newReviewUri)から自動解決して永続化。
    // 未設定のまま「Googleの口コミ投稿を開く」を押すと writereview?placeid= 空でGoogleのエラーページに飛ぶ実害があった(2026-07-16)。
    if (!merged.googleUrl) {
      try {
        const managed = (await kvGet('managed_locations')) || [];
        const hit = managed.find(m => String(m.locId || '').replace(/\//g, '_') === storeId);
        if (hit) {
          const token = await getMasterToken();
          if (token) {
            const locPath = String(hit.locId || '').split('/').slice(-2).join('/'); // "locations/NNN"
            const r = await fetch(`https://mybusinessbusinessinformation.googleapis.com/v1/${locPath}?readMask=metadata`,
              { headers: { Authorization: `Bearer ${token}` } });
            const d = await r.json().catch(() => ({}));
            const auto = d?.metadata?.newReviewUri
              || (d?.metadata?.placeId ? `https://search.google.com/local/writereview?placeid=${d.metadata.placeId}` : '');
            if (auto) {
              merged.googleUrl = auto;
              await kvSet(`survey_${storeId}`, { ...(s || {}), googleUrl: auto }); // 次回からAPIを叩かずKVで即返す
            }
          }
        }
      } catch (e) { /* 自動解決の失敗は無視（従来挙動のまま返す） */ }
    }
    // ★業種を返す（2026-10-27）。口コミページの「良かった点」の選択肢を業種に合わせるために要る。
    //   これが無いと全店で同じ汎用の選択肢が出て、飲食店なのに施術の話が混ざる。
    //   出どころは knowledge → 改ざん検知の正規情報 → GBPのカテゴリ の順。
    if (!merged.category) {
      try {
        const _kn = await kvGet(`knowledge_${storeId}`);
        if (_kn && _kn.category) merged.category = _kn.category;
        if (!merged.category) {
          const _st = await kvGet(`settings_${storeId}`);
          if (_st && _st.info && _st.info.category) merged.category = _st.info.category;
        }
        if (!merged.category) {
          const managed2 = (await kvGet('managed_locations')) || [];
          const hit2 = managed2.find(m => String(m.locId || m.locationName || '').replace(/\//g, '_') === storeId);
          const locPath2 = String((hit2 && (hit2.locId || hit2.locationName)) || '').match(/locations\/[^/]+/);
          const token2 = locPath2 ? await getMasterToken() : null;
          if (locPath2 && token2) {
            const r2 = await fetch(`https://mybusinessbusinessinformation.googleapis.com/v1/${locPath2[0]}?readMask=title,categories`,
              { headers: { Authorization: `Bearer ${token2}` } });
            const d2 = await r2.json().catch(() => ({}));
            const c2 = d2 && d2.categories && d2.categories.primaryCategory;
            if (c2 && c2.displayName) merged.category = c2.displayName;
            if (!merged.title && d2 && d2.title) merged.title = d2.title;
          }
        }
      } catch (e) { /* 業種が取れなくても口コミページ自体は開く */ }
    }
    return res.json(merged);
  }

  // ── リード取得（公開・アンケート完了画面のメール/LINE登録を受け取る） ──
  // 再来店販促リスト用。お客さんのブラウザから叩くため認証不要。
  if (action === 'lead-submit' && req.method === 'POST') {
    const { storeId, email, name, rating } = req.body || {};
    if (!storeId || !email) return res.status(400).json({ error: 'storeId・email必須' });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(email))) return res.status(400).json({ error: 'メール形式が不正です' });
    const key = `leads_${storeId}`;
    const list = await kvGet(key) || [];
    // 同じメールは重複登録しない（最新で上書き）
    const existing = list.findIndex(l => l.email === String(email).toLowerCase());
    const item = {
      id: 'ld' + Date.now().toString(36),
      email: String(email).toLowerCase().slice(0, 120),
      name: String(name || '').slice(0, 60),
      rating: parseInt(rating, 10) || null,
      at: new Date().toISOString(),
    };
    if (existing >= 0) list[existing] = { ...list[existing], ...item, id: list[existing].id };
    else list.unshift(item);
    if (list.length > 2000) list.length = 2000;
    await kvSet(key, list);
    return res.json({ success: true });
  }

  // ── 低評価の店内フィードバック 受け取り（公開・Googleには出さず店舗だけが見る） ──
  if (action === 'feedback-submit' && req.method === 'POST') {
    const { storeId, rating, text, contact } = req.body || {};
    if (!storeId || !text) return res.status(400).json({ error: 'storeId・text必須' });
    const key = `feedback_${storeId}`;
    const list = await kvGet(key) || [];
    const item = {
      id: 'f' + Date.now().toString(36),
      rating: parseInt(rating, 10) || null,
      text: String(text).slice(0, 1000),
      contact: String(contact || '').slice(0, 200),
      at: new Date().toISOString(),
    };
    list.unshift(item);
    if (list.length > 300) list.length = 300;
    await kvSet(key, list);
    // 通知先メールが設定されていれば会社宛に送信（未設定/送信不可でもKV保存は完了しているのでエラーにしない）
    let emailed = false;
    try {
      const survey = await kvGet(`survey_${storeId}`) || {};
      const to = String(survey.feedbackEmail || '').trim();
      if (to) {
        const esc = (s) => String(s || '').replace(/</g, '&lt;');
        emailed = await sendMail(to, `【要対応】低評価フィードバックが届きました（★${item.rating || '-'}）`,
          `<div style="font-family:sans-serif;line-height:1.8"><p>お客様から店内フィードバック（Google非公開）が届きました。</p>
<p><b>評価：</b>★${item.rating || '-'}</p>
<p><b>内容：</b><br>${esc(item.text).replace(/\n/g, '<br>')}</p>
<p><b>連絡先：</b>${esc(item.contact) || '（記入なし）'}</p>
<p style="color:#666;font-size:12px">受信日時：${item.at}</p></div>`);
      }
    } catch (e) { /* メール失敗はKV保存に影響させない */ }
    return res.json({ success: true, emailed });
  }

  if(action==='review-confirmation-email'){
    const {emailConfirmationPage}=await import('../lib/review-confirmation-email-page.js');
    const {publishConfirmedReview}=await import('../lib/review-confirmation-publish.js');
    const paused=await kvGet('meo_paused_stores')||[];
    return emailConfirmationPage(req,res,{get:kvGet,getMany:kvGetMany,set:kvSet,cas:kvCompareSet,config:await kvGet('review_confirmation_routes'),central:{},excluded:p=>unavailableCard(p,paused),bubble:formatBubble,publish:publishConfirmedReview});
  }
  // 週1のGoogle投稿の確認ページ（メール・署名つきリンク）。社長指示 2026-12-03。中身は lib/post-confirmation*.js
  if(action==='post-confirmation-email'){
    const {handlePostConfirmation}=await import('../lib/post-confirmation-admin.js');
    return handlePostConfirmation(action,req,res);
  }
  // 管理者ログイン確認：Google連携(access_token) または メール＋パスワード(pw_session) のどちらか。
  // ★重要: Vercel Cron は管理者Cookieを持たず CRON_SECRET のBearerのみで来る。
  //   cron系アクションは、この共通ゲートより前で「CRON_SECRET一致なら通す」＝ゲートを免除する。
  //   （従来はゲートで401になり cron-rank/cron-tamper 本体に到達できず、cronが一度も発火していなかった）
  const _c = parseCookies(req);
  const access_token = _c.access_token;
  const _isCronAction = ((action === 'post-inventory' && req.method === 'GET') || action === 'cron-rank' || action === 'cron-tamper' || action === 'cron-review-reply' || action === 'cron-review-autopublish' || action === 'review-inventory' || action === 'review-preview' || action === 'stage-review-history' || (action === 'gbp-read' && req.method === 'GET') || (action === 'gbp-info-update' && req.method === 'PATCH') || (action === 'review-reply-fix' && req.method === 'PATCH') || action === 'post-confirm-queue' || action === 'store-line-log' || action === 'post-confirm-inventory' || action === 'post-confirm-switch' || action === 'cron-post-autopublish' || (action === 'review-records' && req.method === 'POST') || (action === 'store-relink' && req.method === 'POST') || (action === 'review-naoshi' && req.method === 'POST'));
  const _cronAuthOk = !!process.env.CRON_SECRET && (req.headers.authorization || '') === `Bearer ${process.env.CRON_SECRET}`;
  // 口コミ返信のLINE承認（cantik.co.jp/line/webhook.php から呼ばれる）。管理者Cookieの代わりに共有の合言葉で通す
  let _approveAuthOk = false;
  if (action === 'review-approve' || action === 'review-edit' || action === 'post-approve' || action === 'post-edit' || action === 'review-mail-approve') {
    const sec = await kvGet('review_approve_secret');
    _approveAuthOk = !!sec && (req.headers.authorization || '') === `Bearer ${sec}`;
    if (!_approveAuthOk) return res.status(401).json({ text: '認証に失敗しました。' });
  }
  if (!(_isCronAction && _cronAuthOk) && !_approveAuthOk) {
    if(!await requireStaff(req,res,{admin:req.method!=='GET'||!['dashboard','knowledge','rankings','shindan','kpi'].includes(action)}))return;
  }


  // 週1のGoogle投稿の事前確認（社長指示 2026-12-03）。KV post_confirmation_enabled が true のときだけ送る・公開する。
  // 投稿の事前確認の入・切（機械用の合言葉だけ。社長指示 2026-12-03「このPCでもできるようにしろ」）。
  if(action==='post-confirm-switch'){
    if(req.method!=='POST'||!_cronAuthOk)return res.status(405).json({error:'機械用の入口です'});
    if(typeof (req.body||{}).enabled!=='boolean')return res.status(400).json({error:'enabled を true か false で指定してください'});
    await kvSet('post_confirmation_enabled',req.body.enabled);
    await kvSet('post_confirmation_switch_log',[{at:new Date().toISOString(),enabled:req.body.enabled},...((await kvGet('post_confirmation_switch_log'))||[])].slice(0,20));
    return res.json({enabled:await kvGet('post_confirmation_enabled')===true});
  }
  // 店から公式LINEに届いた発言の記録（社内の読み取りだけ。2026-12-16）
  if(action==='store-line-log'){
    if(req.method!=='GET'||!_cronAuthOk)return res.status(405).json({error:'機械用の入口です'});
    const {readStoreLog}=await import('../lib/store-line-log.js');
    const since=/^\d{8}$/.test(String(req.query.since||''))?String(req.query.since):'';
    return res.json(await readStoreLog(since,{get:kvGet}));
  }
  if(['post-confirm-queue','post-confirm-inventory','cron-post-autopublish','post-approve','post-edit'].includes(action)){
    const {handlePostConfirmation}=await import('../lib/post-confirmation-admin.js');
    return handlePostConfirmation(action,req,res);
  }
  if(action==='review-confirmation-register'){
    if(req.method!=='POST')return res.status(405).end();
    const {storeId,groupId,dryRun}=req.body||{};
    if(!/^\d+$/.test(storeId||'')||!/^C[0-9a-f]{30,32}$/.test(groupId||''))return res.status(400).json({error:'店舗番号とグループ番号を確認してください。'});
    const managed=await kvGet('managed_locations')||[],paused=await kvGet('meo_paused_stores')||[];
    const store=managed.find(m=>String(m.locationName||m.locId).endsWith('/'+storeId));
    if(!store||unavailableCard(store,paused))return res.status(400).json({error:'稼働店舗を照合できません。'});
    const token=(await kvGet('line_conn__review_alert'))?.token;
    if(!token)return res.status(503).json({error:'LINEの接続情報を取得できません。'});
    const response=await fetch('https://api.line.me/v2/bot/group/'+groupId+'/summary',{headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(7000)});
    if(!response.ok)return res.status(400).json({error:'LINE公式APIでグループを照合できません。'});
    const group=await response.json();
    const key='review_confirmation_routes',current=await kvGet(key);
    if(!current?.enabled)return res.status(409).json({error:'既存の店舗別通知設定を確認してください。'});
    const existing=current.routes.find(r=>r.storeId===storeId);
    if(existing&&existing.to!==groupId)return res.status(409).json({error:'別の通知先が登録済みです。上書きはしていません。'});
    const route={storeId,name:store.title,channel:'line',to:groupId,verified:true,verifiedAt:new Date().toISOString(),source:'LINE公式APIのグループ名を管理者が照合：'+group.groupName};
    const next={...current,routes:[...current.routes.filter(r=>r.storeId!==storeId),route]};
    const {validateConfirmationRoutes}=await import('../lib/review-confirmation.js');validateConfirmationRoutes(next);
    if(dryRun===true)return res.json({preview:true,store:store.title,group:group.groupName,alreadyRegistered:!!existing});
    if(req.body.confirmedGroupName!==group.groupName)return res.status(409).json({error:'表示したグループ名を確認してから保存してください。'});
    if(!await kvCompareSet(key,current,next))return res.status(409).json({error:'別の変更が先に反映されました。読み直してください。'});
    return res.json({saved:true,store:store.title,group:group.groupName,stores:next.routes.length,sent:false});
  }
  // 2026-12-15 店ごとの確認通知が届く状態かを、送らずに確かめる（読むだけ）
  if(action==='review-confirmation-reach'&&req.method==='GET'){
    const {confirmReach}=await import('../lib/confirm-reach.js');
    res.setHeader('Cache-Control','private, no-store');
    return res.json(await confirmReach({kvGet}));
  }
  if(action==='review-confirmation-config'){
    const key='review_confirmation_routes';
    if(req.method==='GET')return res.json({config:await kvGet(key),mail:await kvGet('review_confirmation_mail_transport')});
    if(req.method!=='POST')return res.status(405).end();
    const {validateConfirmationRoutes}=await import('../lib/review-confirmation.js');
    try{
      const next=validateConfirmationRoutes(req.body.config);
      const managed=await kvGet('managed_locations')||[],paused=await kvGet('meo_paused_stores')||[];
      for(const r of next.routes){const m=managed.find(m=>String(m.locationName||m.locId).endsWith('/'+r.storeId));if(!m||unavailableCard(m,paused))throw new Error('稼働店舗だけを登録してください。');}
      await kvSet(key,next);
      if(typeof req.body.mailEnabled==='boolean')await kvSet('review_confirmation_mail_transport',{enabled:req.body.mailEnabled,from:'info@cantik.co.jp'});
      if(next.enabled)await kvSet('review_autoreply_mode','draft');
      return res.json({saved:true,enabled:next.enabled,stores:next.routes.length});
    }catch(e){return res.status(400).json({error:e.message});}
  }
  if(action==='review-confirmation-test'&&req.method==='POST'){
    const {confirmationRevision}=await import('../lib/review-confirmation.js');
    const config=await kvGet('review_confirmation_routes');
    const route=config?.routes?.find(r=>r.storeId===req.body.storeId&&r.verified);
    if(!config?.enabled||!route)return res.status(400).json({error:'照合済みの確認先を指定してください。'});
    const crypto=await import('node:crypto');
    const id=crypto.randomBytes(5).toString('hex');
    const p={id,controlTest:true,demoStoreId:route.storeId,store:'店舗別通知の操作デモ',star:5,name:'試験用',review:'説明が丁寧で分かりやすかったです。',reply:'ご来店いただきありがとうございます。\n\n説明へのお言葉をありがとうございます。\n\nこの度は誠にありがとうございました。\n-操作デモ-',status:'pending'};
    await kvSet(PENDING_PREFIX+id,p);
    const {signEmailAccess}=await import('../lib/review-confirmation-mail.js');
    const previewUrl=route.channel==='email'?'https://meo.cantik.co.jp/api/admin?action=review-confirmation-email&access='+encodeURIComponent(signEmailAccess(p,route,await kvGet('review_approve_secret'))):null;
    return res.json({id,revision:confirmationRevision(p),card:await formatBubble(p),previewUrl,published:false});
  }
  // 店からのメールの返事で承認（Xserverの line-support/review-mail-reply.php から呼ばれる）。2026-12-07
  if(action==='review-mail-approve'){
    if(req.method!=='POST')return res.status(405).end();
    const config=await kvGet('review_confirmation_routes');
    if(!config?.enabled)return res.status(400).json({status:'disabled',text:'店舗別の確認が無効です。'});
    const {mailReplyAction}=await import('../lib/review-mail-reply.js');
    const {publishConfirmedReview}=await import('../lib/review-confirmation-publish.js');
    const {notifyStaffText}=await import('./_review_line.js');
    const paused=await kvGet('meo_paused_stores')||[];
    const b=req.body||{};
    return res.json(await mailReplyAction(b,{get:kvGet,getMany:kvGetMany,set:kvSet,cas:kvCompareSet,config,central:{},excluded:p=>unavailableCard(p,paused),bubble:formatBubble,publish:publishConfirmedReview,notify:t=>notifyStaffText(t,'mail-reply|'+String(b.messageId||''))}));
  }
  // 店の頼みで直した返信案に差し替え、確認を送り直す（機械用の合言葉だけ・dryRun が既定・Googleへは送らない）
  if(action==='review-naoshi'){
    if(req.method!=='POST'||!_cronAuthOk)return res.status(405).json({error:'機械用の入口です'});
    const {applyFix}=await import('../lib/review-naoshi.js');
    const {resendConfirmation}=await import('./_review_line.js');
    const paused=await kvGet('meo_paused_stores')||[];
    const out=await applyFix(req.body||{},{get:kvGet,cas:kvCompareSet,excluded:p=>unavailableCard(p,paused),deliver:resendConfirmation});
    return res.status(out.ok?200:409).json(out);
  }
  if(['review-edit','review-approve'].includes(action)){
    const config=await kvGet('review_confirmation_routes');
    if(config?.enabled){
      const {confirmationAction}=await import('../lib/review-confirmation-runtime.js');
      const {publishConfirmedReview}=await import('../lib/review-confirmation-publish.js');
      const b=req.body||{},paused=await kvGet('meo_paused_stores')||[];
      return res.json(await confirmationAction({action:action==='review-edit'?'text':'decision',sourceType:b.sourceType,groupId:b.groupId,userId:b.userId,text:b.text,id:b.id,revision:b.revision,decision:b.decision},
        {get:kvGet,getMany:kvGetMany,set:kvSet,cas:kvCompareSet,config,central:await kvGet(LINE_TO_KEY)||{},excluded:p=>unavailableCard(p,paused),bubble:formatBubble,publish:publishConfirmedReview}));
    }
  }
  // ── 店舗ごとの更新停止（社長指示 2026-10-06：麻辣王酒場は投稿・返信を含む自動のMEO対策を一旦止める） ──
  //   KV `meo_paused_stores` = [{ lid, title, at, reason }]（lid＝locations/ の数字）
  //   停止中の店は、口コミ自動返信（cron）から外し、投稿・基本情報・属性の更新を受け付けない。
  //   ※ api/posts.js は Instagram 審査中で触れないため、そちらの投稿経路はルール（共有ログ・絶対遵守）で止める。
  const _lidOf = (s) => (String(s || '').match(/locations[\/_](\d+)/) || [])[1] || (/^\d+$/.test(String(s || '')) ? String(s) : '');
  if(action==='review-confirmation-preview'){
    if(req.method==='GET'){
      const paused=await kvGet('meo_paused_stores')||[];
      const stores=(await kvGet('managed_locations')||[]).filter(m=>!unavailableCard(m,paused));
      const groups=await kvGet('line_seen_groups')||{};
      res.setHeader('Cache-Control','private, no-store');
      return res.json({stores:[...new Map(stores.map(m=>[_lidOf(m.locationName||m.locId),{id:_lidOf(m.locationName||m.locId),name:m.title}])).values()].filter(m=>m.id),groups:Object.entries(groups).map(([id,g])=>({id,name:g.name,lastAt:g.lastAt})),mode:'preview-only'});
    }
    if(req.method!=='POST')return res.status(405).json({error:'確認先の案を指定してください。'});
    try{
      const {prepareConfirmationPreview}=await import('../lib/review-confirmation-preview.js');
      const result=await prepareConfirmationPreview({config:req.body?.routes,ids:await kvGet('rv_queue')||[],readRecord:id=>kvGet(PENDING_PREFIX+id),paused:await kvGet('meo_paused_stores')||[],cursor:req.body?.cursor??0});
      res.setHeader('Cache-Control','private, no-store');return res.json(result);
    }catch(e){return res.status(400).json({error:e.message});}
  }
  if (action === 'meo-pause') {
    const list = (await kvGet('meo_paused_stores')) || [];
    if (req.method === 'GET') return res.json({ paused: list });
    if (req.method === 'POST') {
      const b = req.body || {};
      const lid = _lidOf(b.storeId || b.locationName);
      if (!lid) return res.status(400).json({ error: 'storeId（locations_数字）が必要です' });
      const next = list.filter(x => x.lid !== lid);
      if (b.paused !== false) next.push({ lid, title: String(b.title || ''), at: new Date().toISOString(), reason: String(b.reason || '') });
      await kvSet('meo_paused_stores', next);
      return res.json({ success: true, paused: next });
    }
    return res.status(405).json({ error: 'method' });
  }
  if (req.method === 'POST' && ['gbp-post', 'gbp-update', 'gbp-attributes-set'].includes(action)) {
    const lid = _lidOf(req.query.storeId || (req.body || {}).storeId || (req.body || {}).locationName);
    const hit = lid && ((await kvGet('meo_paused_stores')) || []).find(x => x.lid === lid);
    if (hit) return res.status(423).json({ error: `${hit.title || 'この店舗'}は社長指示で更新を停止中です（${String(hit.at).slice(0, 10)}〜）`, paused: true });
  }

  // ── 店舗データの書き出し（読み取りのみ。契約解除・削除の前の退避用）──
  //   社長指示 2026-10-07「麻辣王酒場はラクラクMEOから削除」。消す前に全部残す（§1-34）。
  //   鍵・トークン（gbp_tokens_/ig_conn_/line_conn_）は書き出さない。
  if (action === 'store-export' && req.method === 'GET') {
    const lid = _lidOf(req.query.storeId);
    if (!lid) return res.status(400).json({ error: 'storeId（locations_数字）が必要です' });
    const sid = `locations_${lid}`;
    const keys = ['knowledge', 'rankings', 'review_draft', 'review_stats', 'settings', 'actionlog', 'kpi', 'leads', 'citation',
                  'client', 'comp_history', 'competitors', 'confirm_items', 'meo_memo', 'rank_point', 'post_drafts', 'media', 'aio', 'notion_page'];
    const out = {};
    for (const k of keys) { const v = await kvGet(`${k}_${sid}`); if (v != null) out[`${k}_${sid}`] = v; }
    const managed = ((await kvGet('managed_locations')) || []).find(m => _lidOf(m.locId) === lid) || null;
    // live=1：Googleに出ている口コミ（返信つき）と投稿を全ページ取得する（読み取りのみ）
    let live = null;
    if (req.query.live === '1' && managed && managed.locationName) {
      const token = managed.storeId ? (await getAccessToken(managed.storeId)) || await getMasterToken() : await getMasterToken();
      const H = { Authorization: `Bearer ${token}` };
      const all = async (path, field) => {
        const items = []; let pt = '';
        for (let i = 0; i < 40; i++) {
          const d = await (await fetch(`https://mybusiness.googleapis.com/v4/${managed.locationName}/${path}?pageSize=50${pt ? '&pageToken=' + encodeURIComponent(pt) : ''}`, { headers: H })).json();
          if (d.error) { items.push({ _error: d.error.message }); break; }
          items.push(...(d[field] || [])); pt = d.nextPageToken || ''; if (!pt) break;
        }
        return items;
      };
      live = { reviews: await all('reviews', 'reviews'), posts: await all('localPosts', 'localPosts') };
    }
    return res.json({ exportedAt: new Date().toISOString(), sid, managed, data: out, live });
  }

  // ── 管理対象ロケーション（オーナー登録済みGBPから管理者が選抜して登録） ──
  // GETで現在の管理対象一覧、POST{location,on}で追加/除外。これで「全自動表示」をやめ管理者が判断する。
  if (action === 'managed') {
    if (req.method === 'GET') return res.json({ managed: await kvGet('managed_locations') || [] });
    if (req.method === 'POST') {
      const { location, on } = req.body || {};
      const locId = location && (location.locId || String(location.name || '').match(/locations\/[^/]+/)?.[0]);
      if (!locId) return res.status(400).json({ error: 'locId必須' });
      let list = await kvGet('managed_locations') || [];
      const prev = list.find(m => m.locId === locId);
      list = list.filter(m => m.locId !== locId);
      if (on) list.push({
        locId,
        locationName: location.locationName || (prev && prev.locationName) || '',
        title: location.title || (prev && prev.title) || '',
        clientName: location.clientName || (prev && prev.clientName) || '',
        // 会社名（クライアント分け用）。未指定なら既存値→店舗名の順でフォールバック。
        company: (location.company !== undefined ? String(location.company) : (prev && prev.company)) || location.title || (prev && prev.title) || '',
        address: location.address || (prev && prev.address) || '',
        addedAt: (prev && prev.addedAt) || new Date().toISOString(),
      });
      await kvSet('managed_locations', list);
      return res.json({ success: true, managed: list });
    }
  }

  // ── クライアント（会社）の連絡先メタ情報（メール・電話）。会社名キーの単一マップで保持 ──
  // 店舗のGBP電話を会社の電話として誤表示していた問題への対応。会社ごとに手動で設定・修正できる。
  if (action === 'client-meta') {
    if (req.method === 'GET') return res.json({ meta: await kvGet('client_meta') || {} });
    if (req.method === 'POST') {
      const { company, email, phone } = req.body || {};
      if (!company) return res.status(400).json({ error: 'company必須' });
      const map = await kvGet('client_meta') || {};
      map[String(company)] = {
        email: String(email || '').slice(0, 120),
        phone: String(phone || '').slice(0, 40),
        updatedAt: new Date().toISOString(),
      };
      await kvSet('client_meta', map);
      return res.json({ success: true, meta: map });
    }
  }

  // ── 競合店舗管理（店舗ごと・PDF競合比較や順位比較に使う） ──
  if (action === 'competitors') {
    const { storeId } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const key = `competitors_${storeId}`;
    if (req.method === 'GET') return res.json({ competitors: await kvGet(key) || [] });
    if (req.method === 'POST') {
      const b = req.body || {};
      if (!b.name) return res.status(400).json({ error: '店舗名必須' });
      const list = await kvGet(key) || [];
      const item = {
        id: b.id || ('cmp' + Date.now().toString(36)),
        name: String(b.name).slice(0, 120),
        placeId: String(b.placeId || '').slice(0, 200),
        mapsUrl: String(b.mapsUrl || '').slice(0, 400),
        area: String(b.area || '').slice(0, 80),
        compare: b.compare !== false,
        memo: String(b.memo || '').slice(0, 500),
        addedAt: new Date().toISOString(),
      };
      const idx = list.findIndex(c => c.id === item.id);
      if (idx >= 0) list[idx] = { ...list[idx], ...item }; else list.push(item);
      await kvSet(key, list);
      return res.json({ success: true, competitors: list });
    }
    if (req.method === 'DELETE') {
      const { id } = req.query;
      const list = (await kvGet(key) || []).filter(c => c.id !== id);
      await kvSet(key, list);
      return res.json({ success: true, competitors: list });
    }
  }

  // ── 競合の動き（変化検知）：comp_historyから各競合の口コミ数/評価/順位の増減を算出 ──
  // ※GBP/SerpApiの制約で競合の"新規投稿・写真"は取得不可。口コミ数・評価・順位の推移のみ監視できる。
  if (req.method === 'GET' && action === 'comp-changes') {
    const { storeId } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const hist = await kvGet(`comp_history_${storeId}`) || [];
    const comps = await kvGet(`competitors_${storeId}`) || [];
    const nameById = {}; comps.forEach(c => { nameById[c.id] = c.name; });
    const sorted = [...hist].sort((a, b) => (a.date < b.date ? -1 : 1));
    // 競合IDごとに、値のある観測の系列を作る
    const series = {};
    sorted.forEach(h => (h.comps || []).forEach(c => {
      if (c.id == null) return;
      (series[c.id] = series[c.id] || []).push({ date: h.date, reviews: c.reviews, rating: c.rating, rank: c.rank });
    }));
    const changes = [];
    Object.keys(series).forEach(id => {
      const s = series[id].filter(x => x.reviews != null || x.rating != null || x.rank != null);
      if (s.length < 2) return;
      const last = s[s.length - 1], first = s[0];
      const revDelta = (last.reviews != null && first.reviews != null) ? last.reviews - first.reviews : null;
      const ratDelta = (last.rating != null && first.rating != null) ? Math.round((last.rating - first.rating) * 10) / 10 : null;
      const rankDelta = (last.rank != null && first.rank != null) ? first.rank - last.rank : null; // +で順位UP
      if (!revDelta && !ratDelta && !rankDelta) return;
      changes.push({
        id, name: nameById[id] || '競合', from: first.date, to: last.date, points: s.length,
        reviews: { from: first.reviews, to: last.reviews, delta: revDelta },
        rating: { from: first.rating, to: last.rating, delta: ratDelta },
        rank: { from: first.rank, to: last.rank, delta: rankDelta },
      });
    });
    changes.sort((a, b) => Math.abs(b.reviews.delta || 0) - Math.abs(a.reviews.delta || 0));
    return res.json({ changes });
  }

  // ── LINE公式連携：チャネルアクセストークンの保管／全友だちへの配信（承認制・明示送信のみ） ──
  if (action === 'line-conn') {
    const { storeId } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const key = `line_conn_${storeId}`;
    if (req.method === 'GET') { const c = await kvGet(key); return res.json({ connected: !!(c && c.token) }); }
    if (req.method === 'POST') {
      const t = String((req.body || {}).token || '').trim();
      if (!t) return res.status(400).json({ error: 'チャネルアクセストークンが必要です' });
      await kvSet(key, { token: t });
      return res.json({ success: true });
    }
    if (req.method === 'DELETE') { await kvDel(key); return res.json({ success: true }); }
    return res.status(405).json({ error: 'method' });
  }
  // 接続テスト（Botのプロフィール/クォータ確認）
  if (action === 'line-test') {
    const c = await kvGet(`line_conn_${req.query.storeId}`);
    if (!c || !c.token) return res.status(400).json({ error: 'LINE連携が未設定です' });
    try {
      const r = await fetch('https://api.line.me/v2/bot/info', { headers: { Authorization: `Bearer ${c.token}` } });
      const d = await r.json();
      if (!r.ok) return res.json({ ok: false, error: d.message || `接続失敗(${r.status})` });
      return res.json({ ok: true, name: d.displayName || '', userId: d.userId || '' });
    } catch (e) { return res.json({ ok: false, error: 'LINEに接続できません' }); }
  }
  // 全友だちへ配信（社外送信＝承認制。フロントの明示操作でのみ実行）
  if (action === 'line-broadcast' && req.method === 'POST') {
    const c = await kvGet(`line_conn_${req.query.storeId}`);
    if (!c || !c.token) return res.status(400).json({ error: 'LINE連携が未設定です' });
    const text = String((req.body || {}).text || '').trim();
    if (!text) return res.status(400).json({ error: 'メッセージが空です' });
    try {
      const r = await fetch('https://api.line.me/v2/bot/message/broadcast', {
        method: 'POST', headers: { Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ type: 'text', text: text.slice(0, 4900) }] }),
      });
      if (r.status === 200) return res.json({ success: true });
      const t = await r.text(); let d = {}; try { d = JSON.parse(t); } catch {}
      return res.status(r.status).json({ error: d.message ? `LINE送信失敗: ${d.message}` : `LINE送信失敗(${r.status})` });
    } catch (e) { return res.status(502).json({ error: 'LINE送信に失敗しました: ' + e.message }); }
  }

  // ── 口コミ確認依頼のLINE送信先（社長指示 2026-10-06：★3以下は公式LINEで社長と従業員に確認） ──
  //   トークンは line-conn（storeId=_review_alert）で保存。ここは送信先（userId / groupId）だけを扱う。
  if (action === 'review-alert-line') {
    if (req.method === 'GET') {
      const conn = await kvGet(LINE_TOKEN_KEY);
      const conf = (await kvGet(LINE_TO_KEY)) || {};
      const to = Array.isArray(conf.to) ? conf.to : [];
      return res.json({ connected: !!(conn && conn.token), count: to.length, to: to.map(x => x.slice(0, 7) + '…') });
    }
    if (req.method === 'POST') {
      const b = req.body || {};
      const prev = (await kvGet(LINE_TO_KEY)) || {};
      const to = b.to ? [...new Set((b.to || []).map(x => String(x || '').trim()))] : (prev.to || []);
      const group = b.group !== undefined ? String(b.group || '').trim() : (prev.group || '');
      const bad = [...to, ...(group ? [group] : [])].filter(x => !/^[UCR][0-9a-f]{32}$/.test(x));
      if (bad.length) return res.status(400).json({ error: 'userId / groupId の形式ではありません', bad: bad.map(x => x.slice(0, 7)) });
      await kvSet(LINE_TO_KEY, { to, group, at: new Date().toISOString() });
      return res.json({ success: true, count: to.length, group: group ? group.slice(0, 7) + '…' : '' });
    }
    return res.status(405).json({ error: 'method' });
  }
  if (action === 'review-alert-line-test' && req.method === 'POST') {
    return res.json(await pushTest());
  }
  // 公式LINEのチャネルシークレット（api/line-hook.js の署名検証に使う）。値は返さない
  if (action === 'line-channel-secret') {
    if (req.method === 'GET') return res.json({ set: !!(await kvGet('line_channel_secret__review_alert')) });
    if (req.method === 'POST') {
      const s = String((req.body || {}).secret || '').trim();
      if (!/^[0-9a-f]{32}$/.test(s)) return res.status(400).json({ error: 'チャネルシークレットの形式が違います（32字の英数字）' });
      await kvSet('line_channel_secret__review_alert', s);
      return res.json({ success: true });
    }
    return res.status(405).json({ error: 'method' });
  }
  // 受け口（api/line-hook.js）が見たグループの一覧
  if (action === 'line-seen-groups' && req.method === 'GET') {
    const seen = (await kvGet('line_seen_groups')) || {};
    const conf = (await kvGet(LINE_TO_KEY)) || {};
    return res.json({ groups: Object.entries(seen).map(([id, v]) => ({ id: id.slice(0, 7) + '…', name: v.name, lastAt: v.lastAt, isReviewGroup: id === conf.group })) });
  }
  // LINEの Webhook URL の切り替え（社長のOK後にだけ使う）。to=meo → ラクラクMEOの受け口へ／to=restore → 元に戻す
  if (action === 'line-webhook-switch' && req.method === 'POST') {
    const conn = await kvGet(LINE_TOKEN_KEY);
    if (!conn || !conn.token) return res.status(400).json({ error: 'LINEのトークンが未設定' });
    const H = { Authorization: `Bearer ${conn.token}`, 'Content-Type': 'application/json' };
    const cur = await (await fetch('https://api.line.me/v2/bot/channel/webhook/endpoint', { headers: H })).json();
    const to = (req.body || {}).to;
    let endpoint;
    if (to === 'meo') {
      if (!(await kvGet('line_webhook_prev'))) await kvSet('line_webhook_prev', { endpoint: cur.endpoint || '', at: new Date().toISOString() });
      endpoint = 'https://meo-manager-rho.vercel.app/api/line-hook';
    } else if (to === 'restore') {
      endpoint = ((await kvGet('line_webhook_prev')) || {}).endpoint || 'https://cantik.co.jp/line/webhook.php';
    } else return res.status(400).json({ error: "to は 'meo' か 'restore'" });
    const put = await fetch('https://api.line.me/v2/bot/channel/webhook/endpoint', { method: 'PUT', headers: H, body: JSON.stringify({ endpoint }) });
    const test = await (await fetch('https://api.line.me/v2/bot/channel/webhook/test', { method: 'POST', headers: H, body: JSON.stringify({ endpoint }) })).json();
    return res.json({ before: cur.endpoint || '', after: endpoint, putStatus: put.status, test });
  }
  // ── LINEで打った文で返信案を差し替える（webhook.php が、グループ／個別トークの文字メッセージを渡してくる）──
  //   社長指示 2026-10-07「ラインでこっちが修正して欲しい場合、文をこちらで打てるようにして、それを反映するように」
  //   対象の決め方：①「文を直す」を押した人の、15分以内の次の発言 ②「修正 番号」で始まる発言
  //   それ以外の普段の会話は { ignore: true } を返して何もしない。
  if (action === 'review-edit' && req.method === 'POST') {
    const b = req.body || {};
    const conf = (await kvGet(LINE_TO_KEY)) || {};
    const fromGroup = b.sourceType === 'group' && conf.group && b.groupId === conf.group;
    const fromUser = b.sourceType === 'user' && (conf.to || []).includes(b.userId);
    if (!fromGroup && !fromUser) return res.json({ ignore: true });
    const paused=await kvGet('meo_paused_stores')||[];
    let text = String(b.text || '').trim();
    if(fromGroup && text==='社内ボタン動作試験')return res.json({messages:[await makeControlTest()]});
    if (/^過去/.test(text)) {
      const {historicalMessages}=await import('../lib/review-history.js');
      const messages=await historicalMessages(text);
      if(messages)return res.json({messages});
    }
    let id = '';
    // 「一覧」「次」「確認 番号」（1件ずつ方式の操作）
    if (/^(一覧|いちらん|リスト)$/.test(text)) return res.json({ messages: [{ type: 'text', text: await listText() }] });
    if (/^(次|つぎ|次へ)$/.test(text)) {
      const { next, remaining } = await nextPending();
      return res.json({ messages: next ? [{ type: 'text', text: `確認待ち ${remaining}件。次の口コミです。` },
        { type: 'flex', altText: `口コミの確認：${next.store} ★${next.star}`.slice(0, 390), contents: await formatBubble(next) }]
        : [{ type: 'text', text: '確認待ちの口コミはありません。' }] });
    }
    const read = text.match(/^(原文|返信文)\s*([0-9a-f]{10})$/);
    if (read) {
      const rec = await kvGet(PENDING_PREFIX + read[2]);
      const value = rec && !unavailableCard(rec,paused) && (read[1] === '原文' ? originalComment(rec.review) : rec.reply);
      return res.json({ messages: [{ type: 'text', text: value || '該当する本文がありません。' }] });
    }
    const mk = text.match(/^確認\s*([0-9a-f]{10})$/);
    if (mk) {
      const p0 = await kvGet(PENDING_PREFIX + mk[1]);
      return res.json({ messages: p0 && !unavailableCard(p0,paused) && p0.status === 'pending'
        ? [{ type: 'flex', altText: `口コミの確認：${p0.store} ★${p0.star}`.slice(0, 390), contents: await formatBubble(p0) }]
        : [{ type: 'text', text: 'その番号の確認待ちは見つかりませんでした（対応済みの可能性があります）。' }] });
    }
    const m = text.match(/^修正\s*([0-9a-f]{10})\s*\n?([\s\S]*)$/);
    if (m) { id = m[1]; text = m[2].trim(); }
    else {
      const st = await kvGet(`rv_edit_state_${b.userId || 'x'}`);
      if (st && st.id && Date.now() - new Date(st.at).getTime() < 15 * 60e3) id = st.id;
    }
    if (!id) return res.json({ ignore: true });
    await kvSet(`rv_edit_state_${b.userId || 'x'}`, null);
    const key = PENDING_PREFIX + id;
    const p = await kvGet(key);
    const T = (t) => res.json({ messages: [{ type: 'text', text: t }] });
    if(unavailableCard(p,paused))return T('この口コミは運用停止中のため対象外です。');
    if (!p) return T('対象の口コミが見つかりませんでした。');
    if (p.status !== 'pending') return T(`この口コミはすでに対応済みのため、直せません（${p.status}）。`);
    // 絵文字は消す（cantik全社ルール）。長さはGoogleの上限（4,096字）まで
    const clean = text.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}]/gu, '').replace(/[ \t　]+\n/g, '\n').trim().slice(0, 4000);
    if (!clean) return T('直した文が空でした。もう一度「文を直す」を押して、文を送ってください。');
    const af = findAffirm(clean, p.review), un = findUnsupported(clean, p.review);
    const warnings = [...new Set([...af.affirm, ...un.storeInfo, ...un.visit, ...findEffectClaims(clean), ...findRebuttal(clean)])].slice(0, 4);
    const next = { ...p, reply: clean, humanEdited: true, editedBy: b.userId || '', editedAt: new Date().toISOString(), warnings };
    await kvSet(key, next);
    const label = `${p.store} ★${p.star} ${p.name || ''}さん`;
    return res.json({ messages: [
      { type: 'text', text: `返信案を差し替えました：${label}\n内容を確認して「この返信で送る」を押してください。${warnings.length ? `\n注意：${warnings.join('・')} が含まれています（このまま送ることもできます）。` : ''}` },
      { type: 'flex', altText: `直した返信の確認：${label}`.slice(0, 390), contents: await formatBubble(next) },
    ] });
  }

  // LINE承認の合言葉（webhook.php の config.php と同じ値）。値は返さない
  if (action === 'review-approve-secret') {
    if (req.method === 'GET') return res.json({ set: !!(await kvGet('review_approve_secret')) });
    if (req.method === 'POST') {
      const s = String((req.body || {}).secret || '').trim();
      if (!/^[0-9a-f]{32,}$/.test(s)) return res.status(400).json({ error: '合言葉の形式が違います' });
      await kvSet('review_approve_secret', s);
      return res.json({ success: true });
    }
    return res.status(405).json({ error: 'method' });
  }
  // カードの見本を送る（返信済みの口コミを使う＝押しても「店側で返信済み」で止まり、Googleには何も送られない）
  if (action === 'review-alert-line-card-test' && req.method === 'POST') {
    const b = req.body || {};
    const managed = (await kvGet('managed_locations')) || [];
    const m = managed.find(x => String(x.locId || '').replace(/\//g, '_') === b.storeId) || managed[0];
    const sid = String(m.locId || '').replace(/\//g, '_');
    const token = m.storeId ? (await getAccessToken(m.storeId)) || await getMasterToken() : await getMasterToken();
    const rd = await (await fetch(`https://mybusiness.googleapis.com/v4/${m.locationName}/reviews`, { headers: { Authorization: `Bearer ${token}` } })).json();
    const STAR = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };
    const rv = (rd.reviews || []).find(x => x.reviewReply && x.reviewReply.comment && x.comment);
    if (!rv) return res.status(404).json({ error: '見本に使える返信済みの口コミがありません' });
    const companyMap = (await kvGet('store_company')) || {};
    const r = await pushReviewAlerts([{ reviewId: rv.reviewId, store: m.title, company: companyMap[_lidOf(sid)] || '', sid,
      locationName: m.locationName, star: STAR[rv.starRating] || 0, name: rv.reviewer?.displayName || '',
      date: String(rv.createTime || '').slice(0, 10), review: rv.comment, reply: '【見本】' + rv.reviewReply.comment }], { allowUsers: true });
    return res.json(r);
  }

  // 既にある返信の差し替えカードを送る（監査で見つかった返信。店の了解を取ってから押す・社長指示 2026-10-07 A案）
  //   items=[{ sid, locationName, reviewId, store, star, name, date, review, currentReply, reply }]
  if (action === 'review-replace-cards' && req.method === 'POST') {
    const items = ((req.body || {}).items || []).filter(x => x && x.reviewId && x.locationName && String(x.reply || '').trim());
    if (!items.length) return res.status(400).json({ error: '対象がありません' });
    const companyMap = (await kvGet('store_company')) || {};
    const queue = items.map(x => ({ ...x, company: companyMap[_lidOf(x.sid)] || '', replace: true }));
    return res.json(await pushReviewAlerts(queue, { groupByStore: true }));
  }

  // 店舗ごとの企業名（LINEのカードに「企業名／店舗名」で出す）。KV `store_company` = { lid: 企業名 }
  if (action === 'store-company') {
    const map = (await kvGet('store_company')) || {};
    if (req.method === 'GET') return res.json({ map });
    if (req.method === 'POST') {
      const b = req.body || {};
      for (const [k, v] of Object.entries(b.map || {})) { const lid = _lidOf(k); if (lid) { if (v) map[lid] = String(v).slice(0, 60); else delete map[lid]; } }
      await kvSet('store_company', map);
      return res.json({ success: true, map });
    }
    return res.status(405).json({ error: 'method' });
  }

  // ── 口コミ返信のLINE承認（グループの2人のどちらかが「この返信で送る」を押したらGoogleに投稿する）──
  //   社長指示 2026-10-06「グループでokと連絡したらクチコミするように／2人しかいないからどちらかがokしたらいい」
  //   呼び出し元＝cantik.co.jp/line/webhook.php（LINEの署名はそちらで検証済み）。返す { text } をグループに返信する。
  //   守ること：押した瞬間に記録（二重投稿なし）／停止中の店は送らない／店がすでに返信していたら上書きしない／
  //             送る直前に事実を認める表現・絵文字をもう一度調べる。
  if (action === 'review-approve' && req.method === 'POST') {
    const b = req.body || {};
    const say = (text, extra = {}) => res.json({ text, ...extra });
    // 結果の文に、次の確認待ちのカードを添えて返す（1件ずつ方式・社長指示 2026-10-07）
    const sayNext = async (text, excludeId = '') => p?.controlTest ? say(text) : res.json({ text, messages: await withNext(text, excludeId) });
    const conf = (await kvGet(LINE_TO_KEY)) || {};
    const fromGroup = b.sourceType === 'group' && conf.group && b.groupId === conf.group;
    const fromUser = b.sourceType === 'user' && (conf.to || []).includes(b.userId);
    if (!fromGroup && !fromUser) return say('このトークからは口コミの返信を操作できません。');
    const id = String(b.id || '').replace(/[^0-9a-f]/g, '');
    const key = PENDING_PREFIX + id;
    const p = id ? await kvGet(key) : null;
    if (!p) return say('対象の口コミが見つかりませんでした。ラクラクMEOの口コミ画面で確認してください。');
    if(unavailableCard(p,await kvGet('meo_paused_stores')||[]))return say('この口コミは運用停止中のため対象外です。');
    const label = `${p.store} ★${p.star} ${p.name || ''}さん`;
    const STATUS = { sending: '送信処理中', sent: '送信済み', rejected: '送らないに決定済み', skipped_paused: '更新停止中のため未送信',
                     skipped_replied: '店側で返信済み', skipped_changed: '店側で返信が変わっていたため未送信', blocked: '使えない表現のため未送信', failed: '送信失敗' };
    if (p.status !== 'pending') return sayNext(`この口コミはすでに対応済みです（${STATUS[p.status] || p.status}）：${label}`);
    const now = new Date().toISOString();
    if (b.decision === 'ng') {
      await kvSet(key, { ...p, status: 'rejected', by: b.userId || '', at: now });
      return sayNext(`送らないにしました：${label}`, id);
    }
    // 「文を直す」：押した人が次にこのトークへ送った文で返信案を差し替える（15分以内）。社長指示 2026-10-07
    if (b.decision === 'edit') {
      await kvSet(`rv_edit_state_${b.userId || 'x'}`, { id, at: now });
      // 今の返信案を「素の吹き出し」でもう1通返す（長押しでコピーして直せるように。社長指示 2026-10-20）。
      // ボタンへの返事は応答メッセージ＝LINEの通数に数えられないので、無料枠は使わない。
      const guide = `返信の文を直します：${label}\n下の文をコピーして直し、このトークに送ってください（15分以内）。\n（「修正 ${id}」と書いて改行し、続けて文を送っても直せます）`;
      const msgs = [{ type: 'text', text: guide }];
      if (String(p.reply || '').trim()) msgs.push({ type: 'text', text: String(p.reply).slice(0, 4900) });
      return res.json({ text: guide, messages: msgs });
    }
    // 「あとで」：順番待ちの最後に回して次の1件を出す（店の了解待ちなど）
    if (b.decision === 'later') { if(!p.controlTest)await moveToEnd(id); return sayNext(`あとでにしました：${label}`, id); }
    if (b.decision !== 'ok') return say('操作を判別できませんでした。');
    if(p.controlTest || !p.locationName || !p.reviewId)return say('このカードはGoogleに送信できません。');
    const latest = await kvGet('rv_latest_' + p.reviewId);
    if (latest && latest !== id) return say('返信案が更新されています。最新の確認カードから操作してください。');
    // ★押した瞬間に記録（結果を待たない）。もう1人が続けて押しても「対応済み」になる
    await kvSet(key, { ...p, status: 'sending', by: b.userId || '', at: now });
    const fin = async (status, extra = {}) => kvSet(key, { ...p, status, by: b.userId || '', at: now, doneAt: new Date().toISOString(), ...extra });
    const pausedLids = new Set(((await kvGet('meo_paused_stores')) || []).map(x => x.lid));
    if (pausedLids.has(_lidOf(p.sid) || _lidOf(p.locationName))) { await fin('skipped_paused'); return sayNext(`${p.store}は更新停止中のため送りませんでした。`); }
    const af = findAffirm(p.reply, p.review);
    const un = findUnsupported(p.reply, p.review);
    const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/u.test(p.reply || '');
    // 人がLINEで打った文（humanEdited）は、その人の判断として送る（確認カードで注意は出している）
    const ng = p.humanEdited ? (emoji ? ['絵文字'] : [])
      : [...af.affirm, ...af.restated, ...un.storeInfo, ...un.visit, ...findEffectClaims(p.reply), ...findRebuttal(p.reply), ...(emoji ? ['絵文字'] : [])];
    if (!String(p.reply || '').trim() || ng.length) {
      await fin('blocked');
      return sayNext(`返信案に使えない表現があるため送りませんでした：${label}\n（${ng.slice(0, 3).join('・') || '本文が空'}）\nラクラクMEOの口コミ画面で作り直してください。`);
    }
    const managed = (await kvGet('managed_locations')) || [];
    const m = managed.find(x => String(x.locId || '').replace(/\//g, '_') === p.sid) || {};
    const token = m.storeId ? (await getAccessToken(m.storeId)) || await getMasterToken() : await getMasterToken();
    try {
      const cur = await (await fetch(`https://mybusiness.googleapis.com/v4/${p.locationName}/reviews/${p.reviewId}`, { headers: { Authorization: `Bearer ${token}` } })).json();
      if (cur.error) { await fin('failed', { error: cur.error.message }); return sayNext(`口コミを確認できなかったため送りませんでした：${label}\n（${cur.error.message}）`); }
      if (p.reviewUpdateTime && (p.reviewUpdateTime !== (cur.updateTime || cur.createTime) || (cur.comment || '') !== (p.review || ''))) {
        await fin('skipped_changed'); return sayNext('口コミが変更されました。最新の内容を確認してから返信してください。');
      }
      if (cur.reviewReply && cur.reviewReply.comment) {
        if (!p.replace) { await fin('skipped_replied'); return sayNext(`店側ですでに返信済みのため送りませんでした：${label}`); }
        // 差し替え：監査したときの返信から店が自分で変えていたら上書きしない（麻辣王酒場の例）
        const norm = (x) => String(x || '').replace(/\s+/g, '');
        if (p.currentReply && norm(cur.reviewReply.comment) !== norm(p.currentReply)) {
          await fin('skipped_changed'); return sayNext(`今の返信が監査したときから変わっているため、差し替えませんでした：${label}\n（店側で直された可能性があります）`);
        }
      }
      const pr = await fetch(`https://mybusiness.googleapis.com/v4/${p.locationName}/reviews/${p.reviewId}/reply`, {
        method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ comment: p.reply }),
      });
      const pd = await pr.json();
      if (!pr.ok || pd.error) { const error=pd.error?.message || 'Google HTTP '+pr.status; await fin('failed',{error}); return sayNext(`送信に失敗しました：${label}\n（${error}）`); }
    } catch (e) { await fin('failed', { error: e.message }); return sayNext(`送信に失敗しました：${label}\n（${e.message}）`); }
    await fin('sent');
    // 送信済みの記録（cronが二度作らない）・監査ログ・下書きの片付け
    const sent = new Set((await kvGet('review_reply_sent')) || []); sent.add(p.reviewId);
    await kvSet('review_reply_sent', [...sent].slice(-1000));
    const audit = (await kvGet('review_reply_log')) || [];
    audit.unshift({ at: new Date().toISOString(), store: p.store, reviewId: p.reviewId, star: p.star, reply: p.reply, via: 'LINE承認', by: b.userId || '' });
    if (audit.length > 200) audit.length = 200; await kvSet('review_reply_log', audit);
    const dk = `review_draft_${p.sid}`; const drafts = (await kvGet(dk)) || [];
    await kvSet(dk, drafts.filter(d => d.reviewId !== p.reviewId));
    const done = `口コミへの返信が完了しました。\n${label}\nGoogleが返信を受け付けました。公開表示は審査後です。`;
    let messages;
    try { messages = await withNext(done, id); } catch { messages = [{type:'text',text:done}]; }
    return res.json({ text:done, messages });
  }

  // ── 口コミPOP: 保存デザインテンプレ（Canva/アップロード画像を再利用） ──
  // 画像はCloudinary(/api/posts?action=media)に保管し、ここにはURL＋QR配置などのメタのみ。全店舗共通。
  if (action === 'pop-templates') {
    const key = 'pop_templates';
    if (req.method === 'GET') return res.json({ templates: await kvGet(key) || [] });
    if (req.method === 'POST') {
      const b = req.body || {};
      if (!b.url) return res.status(400).json({ error: '画像URL必須' });
      const q = b.designQr || {};
      const clamp = (v, mn, mx, dflt) => { const n = Number(v); return Number.isFinite(n) ? Math.max(mn, Math.min(mx, n)) : dflt; };
      const item = {
        id: b.id || ('pop' + Date.now().toString(36)),
        name: String(b.name || '無題のデザイン').slice(0, 80),
        url: String(b.url).slice(0, 600),
        publicId: String(b.publicId || '').slice(0, 300),
        width: Number(b.width) || 0,
        height: Number(b.height) || 0,
        designFit: (b.designFit === 'contain') ? 'contain' : 'cover',
        designQrFrame: b.designQrFrame !== false,
        designQr: { x: clamp(q.x, 0, 100, 50), y: clamp(q.y, 0, 100, 80), size: clamp(q.size, 8, 80, 32) },
        createdAt: new Date().toISOString(),
      };
      const list = await kvGet(key) || [];
      const idx = list.findIndex(t => t.id === item.id);
      if (idx >= 0) list[idx] = { ...list[idx], ...item }; else list.unshift(item);
      const trimmed = list.slice(0, 60); // 暴走防止の上限
      await kvSet(key, trimmed);
      return res.json({ success: true, template: item, templates: trimmed });
    }
    if (req.method === 'DELETE') {
      const { id } = req.query;
      const list = (await kvGet(key) || []).filter(t => t.id !== id);
      await kvSet(key, list);
      return res.json({ success: true, templates: list });
    }
  }

  // ── 一覧から非表示（重複・無関係なGBPリスティングを隠す。Google本体は一切変更しない） ──
  // hidden_locations に locId を貯め、ピッカーの既定表示から除外する。戻す(on:false)も可能。
  if (action === 'hidden') {
    if (req.method === 'GET') return res.json({ hidden: await kvGet('hidden_locations') || [] });
    if (req.method === 'POST') {
      const b = req.body || {};
      const id = b.locId || String((b.location || {}).name || '').match(/locations\/[^/]+/)?.[0];
      if (!id) return res.status(400).json({ error: 'locId必須' });
      let list = await kvGet('hidden_locations') || [];
      list = list.filter(x => x !== id);
      if (b.on) list.push(id);
      await kvSet('hidden_locations', list);
      return res.json({ success: true, hidden: list });
    }
  }

  // ── 口コミ獲得KPI 取得（管理側・当月＋前月＋平均満足度）──
  if (action === 'kpi' && req.method === 'GET') {
    const { storeId } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const now = new Date();
    const ym = now.toISOString().slice(0, 7);
    const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1).toISOString().slice(0, 7);
    const cur = { ...KPI_ZERO, ...(await kvGet(`kpi_${storeId}_${ym}`) || {}) };
    const last = { ...KPI_ZERO, ...(await kvGet(`kpi_${storeId}_${prev}`) || {}) };
    const avg = (o) => (o.rateCount > 0 ? Math.round((o.rateSum / o.rateCount) * 10) / 10 : null);
    return res.json({ month: ym, current: cur, previous: last, avgSatisfaction: avg(cur), avgSatisfactionPrev: avg(last) });
  }

  // ── 口コミ獲得KPI 手動修正・リセット（管理側・当月）──
  // スタッフのテストスキャン等で膨らんだ数値を手で正す/ゼロに戻す。
  if (action === 'kpi-set' && req.method === 'POST') {
    const { storeId, values, reset } = req.body || {};
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const ym = new Date().toISOString().slice(0, 7);
    const key = `kpi_${storeId}_${ym}`;
    if (reset) { await kvSet(key, { ...KPI_ZERO }); return res.json({ success: true, current: { ...KPI_ZERO } }); }
    const cur = { ...KPI_ZERO, ...(await kvGet(key) || {}) };
    const fields = ['scan', 'rate', 'survey', 'ai', 'click', 'line', 'lowfb'];
    fields.forEach(f => { if (values && values[f] !== undefined) { const n = parseInt(values[f], 10); cur[f] = Number.isFinite(n) && n >= 0 ? n : 0; } });
    await kvSet(key, cur);
    return res.json({ success: true, current: cur });
  }

  // ── 口コミQR成果：直近6ヶ月のKPI履歴（月別推移テーブル・ファネル用）──
  if (action === 'kpi-history' && req.method === 'GET') {
    const { storeId } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const now = new Date();
    const months = [];
    for (let i = 0; i < 6; i++) {
      const dt = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const ym = dt.toISOString().slice(0, 7);
      const k = { ...KPI_ZERO, ...(await kvGet(`kpi_${storeId}_${ym}`) || {}) };
      const avg = k.rateCount > 0 ? Math.round((k.rateSum / k.rateCount) * 10) / 10 : null;
      months.push({ ym, scan: k.scan || 0, rate: k.rate || 0, survey: k.survey || 0, ai: k.ai || 0, click: k.click || 0, line: k.line || 0, lowfb: k.lowfb || 0, avg });
    }
    return res.json({ months }); // months[0]=今月
  }

  // ── QRコードの再発行：新しいトークンを発行し、旧QR（旧トークン）を無効化 ──
  if (action === 'reissue-qr' && req.method === 'POST') {
    const { storeId } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const key = `survey_${storeId}`;
    const cur = { ...DEFAULT_SURVEY, ...(await kvGet(key) || {}) };
    cur.qrToken = generateId(); // 新トークン。review.htmlはこれと一致しないURLを無効表示にする
    cur.qrReissuedAt = new Date().toISOString();
    await kvSet(key, cur);
    return res.json({ success: true, qrToken: cur.qrToken });
  }

  // ── アンケート設定 取得/保存（管理側）──
  if (action === 'survey') {
    const { storeId } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const key = `survey_${storeId}`;
    if (req.method === 'GET') return res.json({ ...DEFAULT_SURVEY, ...(await kvGet(key) || {}) });
    if (req.method === 'POST') {
      const cur = { ...DEFAULT_SURVEY, ...(await kvGet(key) || {}) };
      const b = req.body || {};
      const next = { ...cur };
      ['title', 'intro', 'ratingQuestion', 'lowHeading', 'lowMsg', 'feedbackEmail', 'completionMsg', 'gateMode', 'googleUrl', 'lineUrl', 'reportComment'].forEach(k => { if (b[k] !== undefined) next[k] = String(b[k]); });
      if (b.qrEnabled !== undefined) next.qrEnabled = !!b.qrEnabled; // boolean（Stringで潰さない）
      if (Array.isArray(b.goodPoints)) next.goodPoints = b.goodPoints.map(s => String(s).slice(0, 30)).filter(Boolean).slice(0, 16);
      if (b.lowThreshold !== undefined) next.lowThreshold = Math.min(5, Math.max(1, parseInt(b.lowThreshold, 10) || 4));
      await kvSet(key, next);
      return res.json({ success: true, survey: next });
    }
  }

  // ── リード一覧/削除/CSV（管理側）──
  if (action === 'leads') {
    const { storeId } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const key = `leads_${storeId}`;
    if (req.method === 'GET') {
      const list = await kvGet(key) || [];
      if (req.query.format === 'csv') {
        const esc = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
        const rows = [['email', 'name', 'rating', 'date'].join(',')]
          .concat(list.map(l => [esc(l.email), esc(l.name), esc(l.rating), esc((l.at || '').slice(0, 10))].join(',')));
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="leads_${storeId}.csv"`);
        return res.status(200).send('﻿' + rows.join('\r\n'));
      }
      return res.json({ leads: list });
    }
    if (req.method === 'DELETE') {
      const { id } = req.query;
      const list = (await kvGet(key) || []).filter(l => l.id !== id);
      await kvSet(key, list);
      return res.json({ success: true, leads: list });
    }
  }

  // ── 低評価フィードバック 一覧/削除（管理側）──
  if (action === 'feedback') {
    const { storeId } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const key = `feedback_${storeId}`;
    if (req.method === 'GET') return res.json({ feedback: await kvGet(key) || [] });
    if (req.method === 'DELETE') {
      const { id } = req.query;
      const list = (await kvGet(key) || []).filter(f => f.id !== id);
      await kvSet(key, list);
      return res.json({ success: true, feedback: list });
    }
  }

  // ── 店舗一覧（GBP連携状況付き）──
  if (req.method === 'GET' && !action) {
    const all = await kvGet('admin_stores') || [];
    // 既定はアーカイブ除外。archived=1でアーカイブ済みのみ返す（復元UI用）
    const list = req.query.archived === '1' ? all.filter(s => s.archived) : all.filter(s => !s.archived);
    const stores = await Promise.all(list.map(async (s) => {
      const gbp = await kvGet(`gbp_tokens_${s.storeId}`);
      return {
        ...s,
        gbpConnected: !!gbp,
        gbpEmail: gbp?.email || null,
        gbpConnectedAt: gbp?.connected_at || null,
        connectUrl: `/api/auth/connect?store=${s.storeId}`,
      };
    }));
    return res.json({ stores });
  }

  // ── 店舗登録 ──
  if (req.method === 'POST' && !action) {
    const { storeName, clientEmail } = req.body;
    if (!storeName) return res.status(400).json({ error: 'storeName必須' });
    const list = await kvGet('admin_stores') || [];
    const storeId = generateId();
    const password = generatePassword();
    const newStore = { storeId, storeName, clientEmail: clientEmail || '', password, createdAt: new Date().toISOString(), active: true };
    list.push(newStore);
    await kvSet('admin_stores', list);
    await kvSet(`client_${storeId}`, newStore);
    return res.json({ success: true, storeId, password, loginUrl: `/report.html?store=${storeId}` });
  }

  // ── 店舗削除（既定=アーカイブ・hard=1で完全削除） ──
  if (req.method === 'DELETE' && !action) {
    const { storeId, hard } = req.query;
    const list = await kvGet('admin_stores') || [];
    if (hard === '1') {
      await kvSet('admin_stores', list.filter(s => s.storeId !== storeId));
      await kvDel(`gbp_tokens_${storeId}`);
      await kvDel(`client_${storeId}`);
      return res.json({ success: true, deleted: true });
    }
    const idx = list.findIndex(s => s.storeId === storeId);
    if (idx < 0) return res.status(404).json({ error: '店舗が見つかりません' });
    list[idx].archived = true;
    list[idx].archivedAt = new Date().toISOString();
    await kvSet('admin_stores', list);
    return res.json({ success: true, archived: true });
  }

  // ── アーカイブから復元 ──
  if (req.method === 'POST' && action === 'unarchive') {
    const storeId = req.query.storeId || (req.body || {}).storeId;
    const list = await kvGet('admin_stores') || [];
    const idx = list.findIndex(s => s.storeId === storeId);
    if (idx < 0) return res.status(404).json({ error: '店舗が見つかりません' });
    delete list[idx].archived;
    delete list[idx].archivedAt;
    await kvSet('admin_stores', list);
    return res.json({ success: true });
  }

  // ── GBP連携解除 ──
  if (req.method === 'DELETE' && action === 'disconnect') {
    const { storeId } = req.query;
    await kvDel(`gbp_tokens_${storeId}`);
    return res.json({ success: true });
  }

  // ── GBP連携状況確認 ──
  if (req.method === 'GET' && action === 'gbp-status') {
    const { storeId } = req.query;
    const gbp = await kvGet(`gbp_tokens_${storeId}`);
    return res.json({
      connected: !!gbp,
      email: gbp?.email || null,
      connectedAt: gbp?.connected_at || null,
    });
  }

  // ── SerpApiで順位を自動取得 ──
  // 月間上限は環境変数 SERPAPI_MONTHLY_LIMIT で設定（既定=無料枠の100/月）。
  // 課金プランに上げた場合はVercel環境変数に契約枠を入れるだけで、コード変更なしで反映される。
  // ※GCP Places API課金事故と同種の「気づかず課金枠突入」を避けるため、既定は安全側(100)。
  const SERPAPI_LIMIT = Math.max(1, parseInt(process.env.SERPAPI_MONTHLY_LIMIT, 10) || 100);
  if (req.method === 'GET' && action === 'serpapi-usage') {
    const ym = new Date().toISOString().slice(0, 7);
    const used = await kvGet(`serpapi_usage_${ym}`) || 0;
    return res.json({ month: ym, used, limit: SERPAPI_LIMIT, remaining: Math.max(0, SERPAPI_LIMIT - used) });
  }

  // ── システムステータス（設定ページ・外部連携と枠の健全性を一目で） ──
  if (req.method === 'GET' && action === 'status') {
    const ym = new Date().toISOString().slice(0, 7);
    let kvOk = true, used = 0, cronLast = null, managedCount = 0, tamperLast = null;
    try {
      used = await kvGet(`serpapi_usage_${ym}`) || 0;
      cronLast = await kvGet('cron_rank_last') || null;
      managedCount = ((await kvGet('managed_locations')) || []).length;
      tamperLast = await kvGet('cron_tamper_last') || null;
    } catch (e) { kvOk = false; }
    let gbp = { connected: false };
    try { gbp = await getMasterInfo(); } catch (e) {}
    return res.json({
      kv: kvOk,
      gbp: { connected: !!gbp.connected, email: gbp.email || '' },
      env: {
        groq: !!process.env.GROQ_API_KEY,
        serpapi: !!process.env.SERPAPI_KEY,
        resend: !!process.env.RESEND_API_KEY,
        cronSecret: !!process.env.CRON_SECRET,
        adminEnv: !!(process.env.ADMIN_USER && process.env.ADMIN_PASS),
      },
      serpapi: { month: ym, used, limit: SERPAPI_LIMIT, remaining: Math.max(0, SERPAPI_LIMIT - used) },
      cronLast: cronLast ? { at: cronLast.at, date: cronLast.date, ok: cronLast.ok, fail: cronLast.fail, targets: cronLast.targets } : null,
      tamperLast: tamperLast ? { at: tamperLast.at, date: tamperLast.date, checked: tamperLast.checked, changed: tamperLast.changed, pending: tamperLast.pending } : null,
      managedStores: managedCount,
    });
  }

  // ── 順位の定期自動取得（Vercel Cron: 毎週月曜3時JST = 0 18 * * 0 UTC）──
  // 安全設計: 優先度「A」の有効KWのみ自動計測。無料枠の20%を手動用に温存し、残枠が尽きたら自動停止。
  // 1回の実行はMAX_CALLS件まで（関数実行時間の上限内に収める）。CRON_SECRET設定時はBearer認証必須。
  if (req.method === 'GET' && action === 'cron-rank') {
    if (process.env.CRON_SECRET && (req.headers.authorization || '') !== `Bearer ${process.env.CRON_SECRET}` && !access_token && !_c.pw_session) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    const _cronProvider = (process.env.RANK_PROVIDER || 'serpapi').toLowerCase();
    const _cronUseSerp = !(_cronProvider === 'dataforseo' && (process.env.DATAFORSEO_B64 || process.env.DATAFORSEO_LOGIN));
    if (_cronUseSerp && !process.env.SERPAPI_KEY) return res.status(500).json({ error: 'SERPAPI_KEY未設定' });
    const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10); // JST日付
    // ── 自己継続(チェーン) ──
    // Vercelの関数上限60秒では1回8件しか測れず、150件の全KW一巡に19日かかっていた。
    // chain=1 で「同日スキップ」を免除し、残件がある限り自分を非同期で呼び続けて当日中に全件を完走させる。
    // 暴走防止: 当日のチェーン回数をKVで数え CHAIN_MAX で打ち切る＋月間コール上限(_dfsMonthlyLimit)は従来どおり有効。
    const _isChain = req.query.chain === '1';
    const _chainKey = `cron_rank_chain_${today}`;
    const CHAIN_MAX = Math.max(1, parseInt(process.env.CRON_RANK_CHAIN_MAX, 10) || 40);
    // 同日の再実行はスキップ（誤操作・外部からの連打で枠を浪費しない。force=1で強制／chain=1は継続なので免除）
    const last = await kvGet('cron_rank_last');
    if (last && last.date === today && req.query.force !== '1' && !_isChain) {
      return res.json({ skipped: '本日はすでに実行済みです', last });
    }
    let _chainCount = 0;
    if (_isChain) {
      _chainCount = (await kvGet(_chainKey)) || 0;
      if (_chainCount >= CHAIN_MAX) return res.json({ chainStopped: `チェーン上限${CHAIN_MAX}回に到達`, date: today });
    }
    const ym = new Date().toISOString().slice(0, 7);
    const usedKey = `serpapi_usage_${ym}`;
    let used = await kvGet(usedKey) || 0;
    // ── プロバイダ別のガード ──
    // SerpApi(無料枠): 月100・20%温存・1回20件。DataForSEO(従量): 月間コール上限＋関数60秒に収まる1回件数。
    const _dfsUsedKey = `dfs_usage_${ym}`;
    let _dfsUsed = _cronUseSerp ? 0 : (await kvGet(_dfsUsedKey) || 0);
    // 従量課金の月間コール上限(安全弁・GCP課金事故の再発防止)。
    // 毎日フル計測=約150件/日×30日=4500コール(≒$9/月)を想定して5000。減らすならenvで上書き。
    const _dfsMonthlyLimit = Math.max(1, parseInt(process.env.DATAFORSEO_MONTHLY_LIMIT, 10) || 5000);
    // 1回の実行件数の上限。並列取得＋時間予算(RANK_TIME_BUDGET_SEC)で実際の件数は自動調整されるため、
    // ここは「予算内で測れるだけ測る」ための天井として大きめに置く（旧=8固定で一巡19日かかっていた）。
    const _dfsPerRun = Math.max(1, parseInt(process.env.DATAFORSEO_MAX_CALLS_PER_RUN, 10) || 200);
    let budget, MAX_CALLS;
    if (_cronUseSerp) {
      const reserve = Math.ceil(SERPAPI_LIMIT * 0.2); // 手動取得用に2割温存
      budget = Math.max(0, SERPAPI_LIMIT - reserve - used);
      MAX_CALLS = Math.min(budget, 20);
    } else {
      budget = Math.max(0, _dfsMonthlyLimit - _dfsUsed);
      MAX_CALLS = Math.min(budget, _dfsPerRun);
    }
    // 対象店舗（GBP管理店＋手動登録）
    const managed = await kvGet('managed_locations') || [];
    const manual = await kvGet('admin_stores') || [];
    const stores = [];
    const seen = new Set();
    for (const m of managed) { const sid = String(m.locId || '').replace(/\//g, '_'); if (sid && !seen.has(sid)) { seen.add(sid); stores.push({ storeId: sid, name: m.title || '' }); } }
    for (const s of manual) { if (s.storeId && !seen.has(s.storeId)) { seen.add(s.storeId); stores.push({ storeId: s.storeId, name: s.storeName || '' }); } }
    // 計測ジョブ＝有効なKW全部（優先度A・Bとも。2026-10-21に変更）
    const jobs = [];
    for (const st of stores) {
      if (!st.name) continue;
      if (/^【デモ】|^\[デモ\]/.test(st.name)) continue; // デモ店舗は実在しないため計測しない（従量課金の無駄）
      const rk = await kvGet(`rankings_${st.storeId}`) || {};
      const meta = rk.meta || {};
      // その店の最終計測日（後段の公平化ソートで使う）。history は日付昇順だが念のため最大値を取る。
      st._lastMeasured = (rk.history || []).reduce((m, h) => (String(h.date) > m ? String(h.date) : m), '');
      // 計測地点(rank_point)があれば ll を付与。無ければ店舗住所からgeocodeして座標を得る
      // （DataForSEOのGoogleマップは座標が実質必須。国レベルだと0件になるため）。
      const rp = await kvGet(`rank_point_${st.storeId}`);
      let ll = (rp && Number.isFinite(+rp.lat) && Number.isFinite(+rp.lng)) ? `${rp.lat},${rp.lng},14z` : '';
      if (!ll) {
        const _kn = await kvGet(`knowledge_${st.storeId}`) || {};
        const _geoQ = _kn.address || st.name;
        if (_geoQ) { const _g = await geocodeQuery(_geoQ); if (_g) ll = `${_g.lat},${_g.lng},14z`; }
      }
      // 当日すでに計測済みのKWは対象から外す（同じKWを二重計測して課金を無駄にし、
      // かつ未計測のKWが残ったまま「完了」に見えてしまう問題を防ぐ。remeasure=1で測り直し）
      const _todayEntry = (rk.history || []).find(h => h.date === today);
      const _doneKws = new Set();
      if (_todayEntry && req.query.remeasure !== '1') {
        (rk.keywords || []).forEach((kw, i) => {
          const v = (_todayEntry.rankings || [])[i];
          if (v !== undefined) _doneKws.add(kw);
        });
      }
      (rk.keywords || []).forEach(kw => {
        const m = meta[kw] || {};
        // 2026-10-21：優先度Bの語が一度も測られていなかった（Aだけを対象にしていたため）。
        // 社長指示「全部のキーワードで取得できるように」。有効な語は優先度に関係なく全部測る。
        // 並び順ではAを先に消化する（予算が尽きたときにBから落ちるように）。
        if (kw && m.enabled !== false && !_doneKws.has(kw)) jobs.push({ st, kw, area: m.area || '', ll, pri: m.priority === 'A' ? 0 : 1 });
      });
    }
    // ── 公平化：長く測られていない店から先に測る ──
    // jobsは「当日まだ測っていないKW」だけなので、1日に何度も走るなら先頭から順で穴なく一巡する。
    // だが実際のcronは1日1回（vercel.json: 0 18 * * *）で、時間予算35秒×並列8＝1回およそ39件が天井。
    // 日が変わるとjobsは再び全件（実測148件）に戻るため、毎日「先頭39件」だけを測り直し、
    // 後半の店は永久に測られない状態になっていた（2026-09-04実測：14店が8/26のまま9日間放置）。
    // → 店ごとの最終計測日が古い順に並べ替えて、取り残された店から先に消化する。
    // 測られていない店から先に。同じ店の中では優先度A→Bの順。
    jobs.sort((a, b) => String(a.st._lastMeasured || '').localeCompare(String(b.st._lastMeasured || '')) || ((a.pri || 0) - (b.pri || 0)));
    // カーソルはremeasure=1（全KWを測り直す）時のみ使う。
    let _cursor = req.query.remeasure === '1' ? (await kvGet('cron_rank_cursor')) : 0;
    if (!Number.isFinite(_cursor) || _cursor >= jobs.length) _cursor = 0;
    const orderedJobs = jobs.length ? jobs.slice(_cursor).concat(jobs.slice(0, _cursor)) : [];
    // カーソルは「実測した件数だけ」進める（取得ループ直後に更新）。
    // 天井(MAX_CALLS)で先行更新すると、時間予算で測れなかった分を飛ばして穴が空くため。
    // 万一取得中に関数が落ちた場合はカーソル据え置き＝同じ範囲を測り直す（重複は許容・欠測は作らない）。
    let ok = 0, fail = 0, _processedCount = 0;
    const processed = [];
    // ── 並列取得＋時間予算 ──
    // 逐次だと1件約5秒＝60秒の関数上限で8件しか測れず、150件の一巡に19日かかっていた。
    // ネットワーク待ちを並列化し、時間予算内で測れるだけ測る。KVは競合を避けるため「取得=並列／保存=逐次」。
    const CONC = Math.max(1, parseInt(process.env.RANK_CONCURRENCY, 10) || 8);
    // 時間予算は関数上限(60秒)から保存処理の余裕を引いた値。予算切れ後は次回のcronが回転カーソルで続きを測る。
    const DEADLINE = Date.now() + (Math.max(10, parseInt(process.env.RANK_TIME_BUDGET_SEC, 10) || 35) * 1000);
    const targetsThisRun = orderedJobs.slice(0, MAX_CALLS);
    // 「1バッチ取得 → そのバッチを即保存」を繰り返す。
    // 全件取得後に一括保存すると60秒超過で強制終了した際に測った分（＝課金済み）が全て失われるため。
    for (let i = 0; i < targetsThisRun.length; i += CONC) {
      if (Date.now() > DEADLINE) break;
      const batch = targetsThisRun.slice(i, i + CONC);
      const rs = await Promise.all(batch.map(async job => {
        try {
          const r = await fetchLocalResults(job.kw, { location: job.area ? `${job.area},Japan` : '', ll: job.ll });
          return { job, ...r };
        } catch (e) { return { job, error: e.message, calls: 1 }; }
      }));
      _processedCount += batch.length;
      // 使用コール数を加算（アトミック・並列でも取りこぼさない）
      const _cAdd = rs.reduce((s, r) => s + (r.calls || 0), 0);
      if (_cAdd) {
        if (_cronUseSerp) used = await kvIncrBy(usedKey, _cAdd);
        else _dfsUsed = await kvIncrBy(_dfsUsedKey, _cAdd);
      }
      // 店舗単位でまとめて保存（同一店の複数KWを1回の読み書きで反映＝書き潰しを防ぐ）
      const byStore = new Map();
      for (const r of rs) {
        const sid = r.job.st.storeId;
        if (!byStore.has(sid)) byStore.set(sid, []);
        byStore.get(sid).push(r);
      }
      for (const [sid, list] of byStore) {
        const ex = await kvGet(`rankings_${sid}`) || { history: [], keywords: [] };
        ex.keywords = ex.keywords || [];
        let entry = ex.history.find(h => h.date === today);
        if (!entry) { entry = { date: today, rankings: [], recordedAt: new Date().toISOString() }; ex.history.push(entry); }
        entry.rankings = entry.rankings || [];
        for (const r of list) {
          if (r.error) { fail++; processed.push({ store: r.job.st.name, kw: r.job.kw, error: r.error }); continue; }
          const target = _normName(r.job.st.name);
          let rank = null;
          (r.list || []).forEach((item, idx) => {
            if (rank) return;
            const t = _normName(item.title);
            if (t && (t.includes(target) || target.includes(t))) rank = item.position || (idx + 1);
          });
          let ki = ex.keywords.indexOf(r.job.kw);
          if (ki < 0) { ex.keywords.push(r.job.kw); ki = ex.keywords.length - 1; }
          entry.rankings[ki] = (Number.isFinite(rank) && rank >= 1) ? rank : null;
          entry.ranksByKw ||= {};entry.ranksByKw[r.job.kw]=entry.rankings[ki];
          entry.requestedPoints ||= {};entry.requestedPoints[r.job.kw]={ll:r.job.ll||'',area:r.job.area||'',provider:process.env.RANK_PROVIDER||'serpapi'};
          ok++;
          processed.push({ store: r.job.st.name, kw: r.job.kw, rank });
        }
        entry.recordedAt = new Date().toISOString();
        ex.history.sort((a, b) => String(a.date).localeCompare(String(b.date)));
        if (ex.history.length > 60) ex.history = ex.history.slice(-60);
        await kvSet(`rankings_${sid}`, ex);

        // ── 競合（追加APIコストなし。いま取ったSERPをそのまま使う） ──
        // 店ごとに KV の読み1回・書き1回にまとめる（1KWごとに往復すると60秒を超えるため）。
        // 競合が未登録の店は、このSERPの上位5店をそのまま競合として入れる。
        try {
          const selfName = (list[0] && list[0].job.st.name) || '';
          let comps = await kvGet(`competitors_${sid}`) || [];
          if (!comps.length) {
            const seed = (list.find(r => !r.error && (r.list || []).length) || {}).list || [];
            comps = (await autoRegisterCompetitors(sid, selfName, seed)) || [];
          }
          const active = comps.filter(c => c.compare !== false);
          if (active.length) {
            const histKey = `comp_history_${sid}`;
            const hist = await kvGet(histKey) || [];
            let touched = false;
            for (const r of list) {
              if (r.error || !(r.list || []).length) continue;
              // 自店の順位に加えて、評価と口コミ数も同じSERPから拾う（競合との差を出すのに要る）
              const me = (() => {
                const t0 = _normName(selfName);
                for (const [i, it] of r.list.entries()) {
                  const t = _normName(it.title);
                  if (t && t0 && (t.includes(t0) || t0.includes(t)))
                    return { rank: it.position || (i + 1), rating: it.rating ?? null, reviews: it.reviews ?? null };
                }
                return { rank: null, rating: null, reviews: null };
              })();
              const selfRank = me.rank;
              const rows = active.map(c => {
                const cPlace = String(c.placeId || '').trim();
                const cn = _normName(c.name);
                for (const [i, it] of r.list.entries()) {
                  if (cPlace && it.place_id && it.place_id === cPlace) return { id: c.id, rank: it.position || (i + 1), rating: it.rating ?? null, reviews: it.reviews ?? null };
                  const t = _normName(it.title);
                  if (cn && t && (t.includes(cn) || cn.includes(t))) return { id: c.id, rank: it.position || (i + 1), rating: it.rating ?? null, reviews: it.reviews ?? null };
                }
                return { id: c.id, rank: null, rating: null, reviews: null };
              });
              const e2 = { date: today, keyword: r.job.kw, self: selfRank, selfRating: me.rating, selfReviews: me.reviews, comps: rows };
              const dup = hist.findIndex(h => h.date === today && h.keyword === r.job.kw);
              if (dup >= 0) hist[dup] = e2; else hist.push(e2);
              touched = true;
            }
            if (touched) {
              while (hist.length > 800) hist.shift();
              await kvSet(histKey, hist);
            }
          }
        } catch (e) { /* 競合の記録に失敗しても順位計測は通す */ }
      }
      // カーソルはバッチ毎に前進（途中終了しても次回は続きから＝欠測を作らない）
      if (jobs.length) await kvSet('cron_rank_cursor', (_cursor + _processedCount) % jobs.length);
    }
    // 競合順位は上の店舗単位ループの中で、同じSERPから追加コストゼロで記録している（2026-10-21）。
    // 1KWごとにKV往復すると60秒を超えるため、店ごとに読み1回・書き1回にまとめてある。
    const summary = {
      at: new Date().toISOString(), date: today,
      provider: _cronUseSerp ? 'serpapi' : 'dataforseo',
      targets: jobs.length, ok, fail,
      measuredThisRun: _processedCount, cursorNext: jobs.length ? (_cursor + _processedCount) % jobs.length : 0,
      capped: jobs.length > MAX_CALLS ? `全${jobs.length}件のうち今回${MAX_CALLS}件を計測（続きは次回・回転カーソルで一巡）` : null,
      budgetStopped: budget <= 0 ? (_cronUseSerp ? '残枠が手動温存分(20%)に達したため停止' : `DataForSEO月間上限(${_dfsMonthlyLimit}コール)に達したため停止`) : null,
      used, limit: SERPAPI_LIMIT,
      dfsUsed: _cronUseSerp ? undefined : _dfsUsed, dfsLimit: _cronUseSerp ? undefined : _dfsMonthlyLimit,
      processed,
    };
    // ── 当日の累計計測数を記録し、残件があれば自分を非同期で呼んで継続（当日中に全KWを完走させる） ──
    const _doneKey = `cron_rank_done_${today}`;
    const _doneToday = await kvIncrBy(_doneKey, ok + fail);
    summary.doneToday = _doneToday;
    summary.chainCount = _chainCount;
    // 注: 関数内から自分を fire-and-forget で呼ぶ「自己継続」はVercel(サーバーレス)ではレスポンス返却時に
    // インスタンスが凍結されリクエストが破棄されるため機能しない（実測で確認）。よって並列＋時間予算で
    // 1回の実行件数を最大化し、残りは回転カーソルで次回に引き継ぐ方式にする。
    // 当日中に残りも測りたい場合は chain=1 を付けて再度呼ぶ（同日ガードを免除）。
    // 残件＝今回の対象（当日未計測のKW）から今回測った分を引いた数。カウンタではなく実データ基準。
    summary.remainingToday = Math.max(0, jobs.length - _processedCount);
    if (_isChain) await kvSet(_chainKey, _chainCount + 1);
    await kvSet('cron_rank_last', summary);

    // 週次サマリーメール（RESEND設定時のみ・設定ページでOFF可）
    try {
      const notifyPref = await kvGet('notify_weekly');
      if (notifyPref !== false && (ok + fail) > 0 && summary.remainingToday === 0) { // 全KW完走時の1通だけ（途中では送らない）
        const to = process.env.ADMIN_USER || ((await kvGet('admin_credential')) || {}).user;
        if (to) {
          const rows = processed.map(p => `<tr><td style="padding:4px 10px;border-bottom:1px solid #eee">${p.store}</td><td style="padding:4px 10px;border-bottom:1px solid #eee">${p.kw}</td><td style="padding:4px 10px;border-bottom:1px solid #eee">${p.error ? '取得失敗' : (p.rank ? p.rank + '位' : '圏外')}</td></tr>`).join('');
          await sendMail(to, `【ラクラクMEO】週次順位レポート（${today}）`,
            `<div style="font-family:sans-serif;color:#1e293b"><h2 style="font-size:18px">週次の順位自動計測が完了しました</h2>
            <p>計測 ${ok}件成功 / ${fail}件失敗（今月のAPI使用 ${used}/${SERPAPI_LIMIT}回）</p>
            ${rows ? `<table style="border-collapse:collapse;font-size:13px"><tr><th style="padding:4px 10px;text-align:left">店舗</th><th style="padding:4px 10px;text-align:left">キーワード</th><th style="padding:4px 10px;text-align:left">順位</th></tr>${rows}</table>` : ''}
            ${summary.capped ? `<p style="color:#b45309">${summary.capped}</p>` : ''}
            ${summary.budgetStopped ? `<p style="color:#b91c1c">${summary.budgetStopped}</p>` : ''}
            <p style="margin-top:14px"><a href="https://meo.cantik.co.jp" style="color:#2e8ff0">ラクラクMEOで詳細を見る →</a></p></div>`);
        }
      }
    } catch (e) { /* メール失敗で本体を落とさない */ }

    return res.json(summary);
  }

  // ── 改ざん検知の定期自動巡回（Vercel Cron: 毎日3時JST = 0 18 * * * UTC）──
  // 正規情報(baseline)を保存済みの管理店を毎日GBPと自動照合→変化があればアラート記録＋メール通知。
  if (req.method === 'GET' && action === 'cron-tamper') {
    if (process.env.CRON_SECRET && (req.headers.authorization || '') !== `Bearer ${process.env.CRON_SECRET}` && !access_token && !_c.pw_session) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    const last = await kvGet('cron_tamper_last');
    if (last && last.date === today && req.query.force !== '1') return res.json({ skipped: '本日はすでに実行済みです', last });
    const masterToken = await getMasterToken();
    const managed = await kvGet('managed_locations') || [];
    let checked = 0, changed = 0, pending = 0;
    const changes = [];
    const paused=await kvGet('meo_paused_stores')||[];
    for (const m of managed) {
      if(unavailableCard(m,paused))continue;
      const locId = String(m.locId || '').replace(/\//g, '_');
      if (!locId) continue;
      const saved = await kvGet(`settings_${locId}`);
      if (!saved || !saved.info) continue; // 正規情報が未保存の店はスキップ
      const locationName = m.locId || m.locationName || '';
      const token = m.storeId ? (await getAccessToken(m.storeId)) || masterToken : masterToken;
      if (!token || !locationName) { pending++; continue; }
      try {
        const got = await fetchCurrentGbpInfo(locationName, token);
        if (got.error) { pending++; continue; }
        const diffs = diffGbpBaseline(saved.info, got.current);
        const now = new Date().toISOString();
        if (diffs.length) {
          const alerts = saved.alerts || [];
          if(alerts.some(a=>!a.resolvedAt&&alertSignature(a.diffs||[])===alertSignature(diffs))){checked++;await kvSet('settings_'+locId,{...saved,lastCheckedAt:now});continue;}
          alerts.unshift({ detectedAt: now, diffs, auto: true });
          if (alerts.length > 20) alerts.length = 20;
          await kvSet(`settings_${locId}`, { ...saved, alerts, lastCheckedAt: now });
          changed++;
          changes.push({ store: m.title || locId, diffs });
        } else {
          await kvSet(`settings_${locId}`, { ...saved, lastCheckedAt: now });
        }
        checked++;
      } catch (e) { pending++; }
    }
    const summary = { at: new Date().toISOString(), date: today, checked, changed, pending };
    await kvSet('cron_tamper_last', summary);
    // 変化を検知したらメール通知（RESEND設定時・通知ONのみ）
    try {
      if (changed > 0 && (await kvGet('notify_tamper')) !== false) {
        const to = process.env.ADMIN_USER || ((await kvGet('admin_credential')) || {}).user;
        if (to) {
          const rows = changes.map(c => `<div style="margin-bottom:8px"><b>${c.store}</b><ul style="margin:2px 0">${c.diffs.map(d => `<li>${d.field}: 「${d.saved}」→「${d.current}」</li>`).join('')}</ul></div>`).join('');
          await sendMail(to, `【ラクラクMEO】ビジネス情報の変更を検知（${today}）`,
            `<div style="font-family:sans-serif;color:#1e293b"><h2 style="font-size:18px">GBPビジネス情報の変更を検知しました</h2><p>${changed}店舗で正規情報との差分を検出しました。表記の差・店舗の更新・第三者の編集を確認してください。差分だけで改ざんとは判断できません。</p>${rows}<p style="margin-top:14px"><a href="https://meo.cantik.co.jp" style="color:#2e8ff0">ラクラクMEOで確認する →</a></p></div>`);
        }
      }
    } catch (e) { /* メール失敗で本体を落とさない */ }
    return res.json(summary);
  }

  // ── 口コミ自動返信のモード切替（'auto' / 'draft' / 'off'）──
  // 既定は 'draft'（KVに値が無ければ送信しない＝安全側に倒す）。
  if (action === 'review-autoreply-mode') {
    if (req.method === 'GET') {
      return res.json({
        mode: (await kvGet('review_autoreply_mode')) || 'draft',
        last: (await kvGet('cron_review_reply_last')) || null,
        logCount: ((await kvGet('review_reply_log')) || []).length,
      });
    }
    if (req.method === 'POST') {
      const m = String((req.body || {}).mode || '');
      if (!['auto', 'draft', 'off'].includes(m)) return res.status(400).json({ error: "mode は auto / draft / off" });
      await kvSet('review_autoreply_mode', m);
      return res.json({ success: true, mode: m });
    }
  }

  // ── 口コミ返信の下書き一覧（★3以下・ゲート未通過・draftモードのもの）──
  if (req.method === 'GET' && action === 'review-drafts') {
    const { storeId } = req.query;
    if (storeId) return res.json({ drafts: (await kvGet(`review_draft_${storeId}`)) || [] });
    const managed = await kvGet('managed_locations') || [];
    const out = [];
    for (const m of managed) {
      const sid = String(m.locId || '').replace(/\//g, '_');
      const d = (await kvGet(`review_draft_${sid}`)) || [];
      if (d.length) out.push({ store: m.title || sid, storeId: sid, count: d.length, drafts: d.slice(0, 10) });
    }
    return res.json({ stores: out, total: out.reduce((a, b) => a + b.count, 0) });
  }

  // ── 口コミ自動返信（Vercel Cron / launchd から叩く）──
  // 設計＝MEOシステム/口コミ自動返信_設計_2026-09.md
  //   ★4-5 … 生成 → 品質ゲート → 自動送信（本文に強いクレームがあれば送らない）
  //   ★3以下 … 生成（クレームは社長の定型）→ 下書き保存 → 送信しない → 公式LINEで社長と従業員に確認依頼
  //   （社長叱責 2026-10-06・麻辣王酒場：★1に「ご指摘のとおりです。店として改めます。」と返した。絶対遵守 §1-40）
  // 停止スイッチ＝KV `review_autoreply_mode`（'auto' / 'draft' / 'off'・既定は 'draft'）
  if (action === 'stage-review-history' && req.method === 'POST') {
    const {saveReviewHistory}=await import('../lib/review-history.js');
    return saveReviewHistory(req,res);
  }
  // 2026-12-08 機械から Google の読み取りだけを通す入口（社長指示「全部サーバーに移して」）。
  //   PCやsv601にGoogleの鍵を置かずに、実績・登録内容・投稿一覧を読めるようにする。GETだけ・決まった4つの住所だけ。
  if (action === 'gbp-read' && req.method === 'GET') {
    const url = String(req.query.url || '');
    const ok = /^https:\/\/(businessprofileperformance|mybusinessbusinessinformation|mybusinessaccountmanagement|mybusiness)\.googleapis\.com\/(v1|v4)\//.test(url);
    if (!ok) return res.status(400).json({ error: '読める住所ではありません' });
    const sid = String(req.query.storeId || '');
    const token = (sid && await getAccessToken(sid)) || await getMasterToken();
    if (!token) return res.status(409).json({ error: 'Googleの接続がありません' });
    const r = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
    const body = await r.text();
    res.status(r.status).setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.send(body);
  }
  // 2026-12-09 機械から店のGoogleの登録内容（メニュー・予約URL・説明・営業時間・サイトURL）を書き換える入口
  //   社長指示「サーバーで上げれるように全部できないの？サブスク関連のもの」。PCにGoogleの鍵を置かずに直せるようにする。
  //   PATCH /api/admin?action=gbp-info-update  本文 { location:'locations/数字', serviceItems?, attributes?, description?, websiteUri?, regularHours?, closedDays?, specialOpen?, dryRun? }
  //   closedDays＝['YYYY-MM-DD',…] を休みに、specialOpen＝[{date,open:'HH:MM',close:'HH:MM'}] をその日だけの営業時間にする。
  //   ほかの日の特別営業時間は残す（2026-12-09 社長「年末年始の休みを書き込める入口…作って」）。
  //   書けるのは管理中の店（managed_locations）だけ。停止中の店・カテゴリ・店名・電話・住所は触らない。
  //   書く前に今の値を読み、変更前と変更後をKV gbp_info_change_log に残す（直近100件）。
  if (action === 'gbp-info-update' && req.method === 'PATCH') {
    const b = req.body || {};
    const lid = _lidOf(b.location);
    if (!lid) return res.status(400).json({ error: 'location を locations/数字 で指定してください' });
    const managed = (await kvGet('managed_locations')) || [];
    const store = managed.find(m => _lidOf(m.locationName || m.locId) === lid);
    if (!store) return res.status(404).json({ error: '管理中の店ではありません' });
    if (unavailableCard(store, (await kvGet('meo_paused_stores')) || [])) return res.status(403).json({ error: '停止中の店です' });
    const loc = 'locations/' + lid;
    const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/u;
    const texts = [];
    const token = (store.storeId && await getAccessToken(store.storeId)) || await getMasterToken();
    if (!token) return res.status(409).json({ error: 'Googleの接続がありません' });
    const B = 'https://mybusinessbusinessinformation.googleapis.com/v1/';
    const gget = async (u) => { const r = await fetch(u, { headers: { Authorization: 'Bearer ' + token } }); return r.json(); };
    const before = await gget(B + loc + '?readMask=title,categories,serviceItems,profile,websiteUri,regularHours,specialHours');
    if (before.error) return res.status(502).json({ error: before.error.message || '今の登録を読めません' });
    const body = {}, mask = [];
    if (Array.isArray(b.serviceItems)) {
      if (b.serviceItems.length > 100) return res.status(400).json({ error: 'メニューは100件までです' });
      const cat = before.categories?.primaryCategory?.name;
      // 2026-12-22：項目ごとの業種と、Googleの既定のサービスを保てるようにした（指定が無ければ今までどおり主業種の自由入力）
      const cats = [cat, ...(before.categories?.additionalCategories || []).map(c => c.name)].filter(Boolean);
      const items = [];
      for (const s of b.serviceItems) {
        if (s?.serviceTypeId) {
          if (!/^job_type_id:[a-z0-9_]+$/.test(String(s.serviceTypeId))) return res.status(400).json({ error: '既定のサービスの番号が不正です: ' + String(s.serviceTypeId).slice(0, 40) });
          const sd = String(s?.description || '').replace(/\s*\n\s*/g, '').replace(/\s+/g, ' ').trim();
          if (sd.length > 300) return res.status(400).json({ error: '説明は300字までです: ' + s.serviceTypeId });
          if (sd) texts.push(sd);
          const st = { structuredServiceItem: { serviceTypeId: String(s.serviceTypeId), ...(sd ? { description: sd } : {}) } };
          if (s.price !== undefined && s.price !== null && s.price !== '') {
            if (!/^\d{1,7}$/.test(String(s.price))) return res.status(400).json({ error: '料金は円の整数で指定してください: ' + s.serviceTypeId });
            st.price = { currencyCode: 'JPY', units: String(s.price) };
          }
          items.push(st); continue;
        }
        if (s?.category && !cats.includes(String(s.category))) return res.status(400).json({ error: 'その業種はこの店に登録されていません: ' + String(s.category).slice(0, 60) });
        const name = String(s?.name || '').replace(/\s+/g, ' ').trim(), desc = String(s?.description || '').replace(/\s*\n\s*/g, '').replace(/\s+/g, ' ').trim();  // Googleは改行と連続空白を断る
        if (!name || name.length > 140 || desc.length > 300) return res.status(400).json({ error: 'メニュー名は1〜140字・説明は300字までです: ' + name.slice(0, 30) });
        texts.push(name, desc);
        const it = { freeFormServiceItem: { category: s.category ? String(s.category) : cat, label: { displayName: name, languageCode: 'ja', ...(desc ? { description: desc } : {}) } } };
        if (s.price !== undefined && s.price !== null && s.price !== '') {
          if (!/^\d{1,7}$/.test(String(s.price))) return res.status(400).json({ error: '料金は円の整数で指定してください: ' + name.slice(0, 30) });
          it.price = { currencyCode: 'JPY', units: String(s.price) };
        }
        items.push(it);
      }
      body.serviceItems = items; mask.push('serviceItems');
    }
    if (typeof b.description === 'string') {
      if (!b.description.trim() || b.description.length > 750) return res.status(400).json({ error: '説明は1〜750字です' });
      texts.push(b.description); body.profile = { description: b.description }; mask.push('profile.description');
    }
    if (typeof b.websiteUri === 'string') {
      if (!/^https?:\/\/\S+$/.test(b.websiteUri)) return res.status(400).json({ error: 'サイトURLが不正です' });
      body.websiteUri = b.websiteUri; mask.push('websiteUri');
    }
    if (b.regularHours && Array.isArray(b.regularHours.periods)) { body.regularHours = { periods: b.regularHours.periods }; mask.push('regularHours'); }
    if (Array.isArray(b.closedDays) || Array.isArray(b.specialOpen)) {
      const D = /^(\d{4})-(\d{2})-(\d{2})$/, T = /^([01]\d|2[0-3]):([0-5]\d)$/;
      const toDate = (x) => { const m = D.exec(String(x || '')); if (!m) return null; const [y, mo, d] = m.slice(1).map(Number); const dt = new Date(Date.UTC(y, mo - 1, d)); return dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d ? { year: y, month: mo, day: d } : null; };
      const keyOf = (o) => `${o.year}-${String(o.month).padStart(2, '0')}-${String(o.day).padStart(2, '0')}`;
      const toTime = (x) => { const m = T.exec(String(x || '')); return m ? { hours: Number(m[1]), minutes: Number(m[2]) } : null; };
      const add = [];
      for (const x of b.closedDays || []) { const d = toDate(x); if (!d) return res.status(400).json({ error: '休みの日は YYYY-MM-DD で指定してください: ' + x }); add.push({ startDate: d, endDate: d, closed: true }); }
      for (const x of b.specialOpen || []) {
        const d = toDate(x?.date), o = toTime(x?.open), c = toTime(x?.close);
        if (!d || !o || !c) return res.status(400).json({ error: '営業時間は {date:YYYY-MM-DD, open:HH:MM, close:HH:MM} で指定してください' });
        add.push({ startDate: d, endDate: d, openTime: o, closeTime: c });
      }
      if (!add.length || add.length > 60) return res.status(400).json({ error: '特別営業時間は1〜60件です' });
      const days = new Set(add.map(p => keyOf(p.startDate)));
      const keep = (before.specialHours?.specialHourPeriods || []).filter(p => !days.has(keyOf(p.startDate)));
      body.specialHours = { specialHourPeriods: [...keep, ...add] }; mask.push('specialHours');
    }
    const URL_ATTR = ['attributes/url_appointment', 'attributes/url_menu', 'attributes/url_order_ahead', 'attributes/url_reservations'];
    let attrs = null;
    if (b.attributes && typeof b.attributes === 'object') {
      attrs = [];
      for (const [k, v] of Object.entries(b.attributes)) {
        const name = k.startsWith('attributes/') ? k : 'attributes/' + k;
        if (!URL_ATTR.includes(name)) return res.status(400).json({ error: '書けるのは予約・メニューのURLだけです: ' + name });
        if (!/^https:\/\/\S+$/.test(String(v))) return res.status(400).json({ error: 'URLはhttpsで指定してください: ' + name });
        attrs.push({ name, uriValues: [{ uri: String(v) }] });
      }
      if (!attrs.length) attrs = null;
    }
    if (texts.some(x => EMOJI.test(x))) return res.status(400).json({ error: '絵文字は使えません' });
    if (!mask.length && !attrs) return res.status(400).json({ error: '書き換える項目がありません' });
    const beforeAttrs = attrs ? await gget(B + loc + '/attributes') : null;
    if (b.dryRun) return res.json({ dryRun: true, title: before.title, updateMask: mask, body, attributes: attrs, before: { serviceItems: before.serviceItems || [], attributes: beforeAttrs?.attributes || [], specialHours: before.specialHours || null } });
    const log = async (rec) => { const l = (await kvGet('gbp_info_change_log')) || []; await kvSet('gbp_info_change_log', [{ at: new Date().toISOString(), loc, title: before.title, ...rec }, ...l].slice(0, 100)); };
    await log({ kind: '変更前', before, beforeAttrs: beforeAttrs?.attributes || null });
    const out = { title: before.title };
    if (mask.length) {
      const r = await fetch(B + loc + '?updateMask=' + encodeURIComponent(mask.join(',')), { method: 'PATCH', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const d = await r.json();
      if (d.error) { await log({ kind: '失敗', error: d.error.message }); return res.status(502).json({ error: d.error.message || '更新に失敗しました', details: d.error.details }); }
      out.updated = mask; out.serviceItems = (d.serviceItems || []).length;
    }
    if (attrs) {
      const r = await fetch(B + loc + '/attributes?attributeMask=' + encodeURIComponent(attrs.map(a => a.name).join(',')), { method: 'PATCH', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: loc + '/attributes', attributes: attrs }) });
      const d = await r.json();
      if (d.error) { await log({ kind: '失敗', error: d.error.message, part: 'attributes' }); return res.status(502).json({ error: d.error.message || 'URLの更新に失敗しました', details: d.error.details, ...out }); }
      out.attributes = attrs.map(a => a.name);
    }
    await log({ kind: '変更後', ...out });
    return res.json({ success: true, ...out });
  }
  if (action === 'post-inventory' && req.method === 'GET') {
    const location=(await kvGet('managed_locations')||[]).find(m=>_lidOf(m.locationName)===req.query.store);
    if (!location || unavailableCard(location, await kvGet('meo_paused_stores')||[])) return res.status(404).json({error:'対象店舗なし'});
    const token=(location.storeId && await getAccessToken(location.storeId)) || await getMasterToken();
    const query=new URLSearchParams({pageSize:'100'});
    if(req.query.cursor)query.set('pageToken',String(req.query.cursor));
    const page=await fetch('https://mybusiness.googleapis.com/v4/'+location.locationName+'/localPosts?'+query,{headers:{Authorization:'Bearer '+token}});
    if(!page.ok)return res.status(page.status).json({error:'Googleの投稿を取得できませんでした'});
    const data=await page.json();
    return res.json({policyVersion:BASELINE_VERSION,posts:(data.localPosts||[]).map(p=>({name:p.name,created:p.createTime,updated:p.updateTime,state:p.state,summary:p.summary,url:p.searchUrl,media:p.media||[],callToAction:p.callToAction||null,topicType:p.topicType,event:p.event||null,offer:p.offer||null})),next:data.nextPageToken||''});
  }
  if (action === 'review-inventory' && req.method === 'GET') {
    const {reviewInventory}=await import('../lib/review-run.js');
    return reviewInventory(req,res);
  }
  // 2026-12-10 Googleに出ている返信を直す（今の返信が before と同じときだけ）。社長指示「現状の口コミでも変な文章などあったら直せ」
  if (action === 'review-reply-fix' && req.method === 'PATCH') {
    const {fixReply}=await import('../lib/review-run.js');
    return fixReply(req,res);
  }
  if (action === 'review-preview' && req.method === 'POST') {
    const {previewReview}=await import('../lib/review-run.js');
    return previewReview(req,res);
  }
  // 店へ知らせてから3日返事が無い口コミの返信をGoogleへ公開する（社長指示 2026-12-03・承認例外⑦）。
  // 2026-12-17 社長「馨屋の1件も原因調べて出して」「羊大厨の…情報消しておいて」「他も確認して」。
  // 口コミの承認待ちの記録を機械から直す入口（合言葉だけ）。dryRun が既定。
  //  reopen: Googleから読めずに失敗した記録を承認待ちへ戻す（送信はしていない失敗だけ）
  //  close : 口コミが消えた・正しい返信がもう出ている記録を終わった状態にする
  //  purgeLid: 契約終了の店の記録を消す（下の一覧の店だけ）
  if (action === 'store-relink') {
    if (req.method !== 'POST' || !_cronAuthOk) return res.status(401).json({ error: '機械用の入口です' });
    const { kvScanKeys, kvGetMany, kvCompareSet } = await import('./_kv.js');
    const { relinkStore } = await import('../lib/store-relink.js');
    const b = req.body || {};
    const out = await relinkStore({ from: b.from, globals: Array.isArray(b.globals) ? b.globals.map(String) : [], dryRun: b.dryRun !== false, undo: b.undo === true },
      { get: kvGet, set: kvSet, scan: kvScanKeys, many: kvGetMany, compareSet: kvCompareSet });
    return res.status(out.error ? 400 : 200).json(out);
  }
  if (action === 'review-records' && req.method === 'POST') {
    if (!_cronAuthOk) return res.status(401).json({ error: '機械用の入口です' });
    const { kvDel, kvScanKeys } = await import('./_kv.js');
    const b = req.body || {}, dry = b.dryRun !== false, out = { dryRun: dry, reopened: [], closed: [], deleted: [], skipped: [] };
    for (const id of b.reopen || []) {
      const k = PENDING_PREFIX + String(id).replace(/[^0-9a-f]/g, ''), p = await kvGet(k);
      if (!p || p.status !== 'failed' || !/取得できない/.test(p.resultText || '')) { out.skipped.push([id, p ? p.status : 'なし']); continue; }
      if (!dry) await kvSet(k, { ...p, status: 'pending', reopenedAt: new Date().toISOString(), prevResult: p.resultText });
      out.reopened.push([id, p.store]);
    }
    const CLOSE = ['skipped_changed', 'skipped_replied', 'sent'];
    for (const c of b.close || []) {
      const k = PENDING_PREFIX + String(c.id || '').replace(/[^0-9a-f]/g, ''), p = await kvGet(k);
      if (!p || !CLOSE.includes(c.status) || !['pending', 'failed', 'needs_check'].includes(p.status)) { out.skipped.push([c.id, p ? p.status : 'なし']); continue; }
      if (!dry) await kvSet(k, { ...p, status: c.status, closedAt: new Date().toISOString(), closeNote: String(c.note || '').slice(0, 200) });
      out.closed.push([c.id, p.store, c.status]);
    }
    // 2026-12-17 Googleに却下された投稿を承認待ちへ戻す（中身の差し替えは --入れ替え --連絡しない、公開は cron-post-autopublish）
    for (const k0 of b.postReopen || []) {
      const k = 'post_pending_' + String(k0).replace(/^post_pending_/, '').replace(/[^0-9A-Za-z_\-]/g, ''), p = await kvGet(k);
      if (!p || !(p.status === 'failed' && p.rejectedAt) && !(['needs_check', 'skipped_duplicate'].includes(p.status) && b.confirmRejected === true)) { out.skipped.push([k0, p ? p.status : 'なし']); continue; }
      if (!dry) await kvSet(k, { ...p, status: 'pending', postName: '', reopenedAt: new Date().toISOString(), prevPostName: p.postName || '', prevResult: p.resultText || '' });
      out.reopened.push([k0, p.store]);
    }
    const ENDED_PURGE = ['14984985453847878910'];
    if (b.purgeLid) {
      const lid = String(b.purgeLid);
      if (!ENDED_PURGE.includes(lid)) return res.status(400).json({ error: '消せる店ではありません' });
      const keys = new Set(await kvScanKeys('*' + lid + '*'));
      for (const k of await kvScanKeys(PENDING_PREFIX + '*')) {
        const p = await kvGet(k);
        if (p && String(p.locationName || p.sid || '').endsWith(lid)) { keys.add(k); if (p.reviewId && await kvGet('rv_latest_' + p.reviewId)) keys.add('rv_latest_' + p.reviewId); }
      }
      for (const k of keys) { if (!dry) await kvDel(k); out.deleted.push(k); }
    }
    return res.json(out);
  }
  if (req.method === 'GET' && action === 'cron-review-autopublish') {
    const { autoPublishStale } = await import('../lib/review-autopublish.js');
    const { publishConfirmedReview } = await import('../lib/review-confirmation-publish.js');
    const { kvScanKeys } = await import('./_kv.js');
    const { notifyStaffText } = await import('./_review_line.js');
    if ((await kvGet('review_autoreply_mode') || 'draft') === 'off') return res.json({ skipped: '口コミの自動返信が止まっています' });
    const force = req.query.force === '1';
    const out = await autoPublishStale({ kvScanKeys, kvGet, kvSet, publish: publishConfirmedReview, prefix: PENDING_PREFIX, max: force ? 60 : 10, dryRun: req.query.inspect === '1', force, retryOnly: req.query.retry === '1', notify: notifyStaffText });
    if (req.query.inspect !== '1') await kvSet(req.query.retry === '1' ? 'cron_review_retry_last' : 'cron_review_autopublish_last', { at: new Date().toISOString(), ...out });
    return res.json(out);
  }
  if (req.method === 'GET' && action === 'cron-review-reply') {
    const { runReviews } = await import('../lib/review-run.js');
    return runReviews(req, res);
  }

  // ── 営業デモ用のサンプル店舗を作成/削除（実データと同じKVに入れるので全機能がそのまま動く） ──
  if (action === 'seed-demo' && req.method === 'POST') {
    const DID = 'demo-store';
    const now = new Date();
    const ym = now.toISOString().slice(0, 7);
    const prevYm = new Date(now.getFullYear(), now.getMonth() - 1, 1).toISOString().slice(0, 7);
    const dstr = (daysAgo) => new Date(now - daysAgo * 86400000).toISOString().slice(0, 10);
    // 手動店舗として登録（サイドバー・店舗管理に出る）
    const stores = await kvGet('admin_stores') || [];
    if (!stores.some(s => s.storeId === DID)) {
      stores.push({ storeId: DID, storeName: '【デモ】さくら美容室 渋谷店', clientEmail: '', password: 'demo1234', createdAt: now.toISOString(), active: true, isDemo: true });
      await kvSet('admin_stores', stores);
    }
    // 企業ナレッジ
    await kvSet(`knowledge_${DID}`, {
      storeName: '【デモ】さくら美容室 渋谷店', category: '美容室', postalCode: '150-0002',
      address: '東京都渋谷区渋谷2-1-1', phone: '03-1234-5678', businessDays: '火〜日', closedDays: '毎週月曜',
      businessHours: '10:00〜20:00', parking: '近隣コインパーキング利用', nearbyLandmarks: 'JR渋谷駅 東口から徒歩5分',
      description: '渋谷駅徒歩5分の隠れ家サロン。縮毛矯正とヘアカラーが得意で、丁寧なカウンセリングが好評です。',
      strengths: '経験10年以上のスタイリストが在籍。髪質改善・縮毛矯正が得意。個室でゆったり施術。',
      expertise: '毛髪診断士在籍・縮毛矯正の症例2000件以上', services: 'カット/カラー/縮毛矯正/トリートメント/ヘッドスパ',
      serviceArea: '渋谷区・目黒区・世田谷区', targetCustomer: '20〜40代の働く女性',
      keywords: ['渋谷 美容室', '渋谷 縮毛矯正', '渋谷 髪質改善'], updatedAt: now.toISOString(), isDemo: true,
    });
    // 対策キーワード（順位履歴つき・優先度・エリア）
    await kvSet(`rankings_${DID}`, {
      keywords: ['渋谷 美容室', '渋谷 縮毛矯正', '渋谷 髪質改善', '渋谷 ヘッドスパ', '渋谷 カラー 上手い'],
      meta: {
        '渋谷 美容室': { area: '渋谷区', category: '今すぐ客', priority: 'A', enabled: true },
        '渋谷 縮毛矯正': { area: '渋谷区', category: '悩み・目的', priority: 'A', enabled: true },
        '渋谷 髪質改善': { area: '渋谷区', category: '悩み・目的', priority: 'B', enabled: true },
        '渋谷 ヘッドスパ': { area: '渋谷区', category: '差別化', priority: 'B', enabled: true },
        '渋谷 カラー 上手い': { area: '渋谷区', category: '差別化', priority: 'C', enabled: true },
      },
      history: [
        { date: dstr(28), rankings: [8, 12, 15, 6, 20], recordedAt: now.toISOString() },
        { date: dstr(21), rankings: [6, 10, 14, 5, 18], recordedAt: now.toISOString() },
        { date: dstr(14), rankings: [5, 9, 12, 4, 16], recordedAt: now.toISOString() },
        { date: dstr(7), rankings: [4, 7, 11, 4, 15], recordedAt: now.toISOString() },
        { date: dstr(1), rankings: [3, 6, 10, 3, 14], recordedAt: now.toISOString() },
      ],
    });
    // 競合＋競合順位の記録
    const compA = 'demo-cmp-a', compB = 'demo-cmp-b';
    await kvSet(`competitors_${DID}`, [
      { id: compA, name: 'BEAUTY SALON Lumiere', placeId: '', area: '渋谷区', compare: true, memo: '駅近・価格帯やや高め', addedAt: now.toISOString() },
      { id: compB, name: 'hair studio Neo 渋谷', placeId: '', area: '渋谷区', compare: true, memo: 'カラー訴求が強い', addedAt: now.toISOString() },
    ]);
    await kvSet(`comp_history_${DID}`, [
      { date: dstr(14), keyword: '渋谷 美容室', self: 5, comps: [{ id: compA, rank: 2 }, { id: compB, rank: 7 }] },
      { date: dstr(7), keyword: '渋谷 美容室', self: 4, comps: [{ id: compA, rank: 2 }, { id: compB, rank: 6 }] },
      { date: dstr(1), keyword: '渋谷 美容室', self: 3, comps: [{ id: compA, rank: 3 }, { id: compB, rank: 8 }] },
      { date: dstr(1), keyword: '渋谷 縮毛矯正', self: 6, comps: [{ id: compA, rank: 4 }, { id: compB, rank: null }] },
    ]);
    // KPI（当月＋前月）
    await kvSet(`kpi_${DID}_${ym}`, { scan: 46, rate: 0, survey: 31, ai: 18, click: 27, line: 9, lowfb: 2, rateSum: 142, rateCount: 31 });
    await kvSet(`kpi_${DID}_${prevYm}`, { scan: 38, rate: 0, survey: 24, ai: 12, click: 19, line: 6, lowfb: 3, rateSum: 106, rateCount: 24 });
    // 口コミ統計（レポート・クライアント配布用）
    await kvSet(`review_stats_${DID}`, { averageRating: 4.6, totalCount: 128, unrepliedCount: 3, distribution: { 1: 3, 2: 5, 3: 12, 4: 38, 5: 70 }, updatedAt: now.toISOString() });
    // survey（担当者コメント・アンケート設定の既定）
    await kvSet(`survey_${DID}`, { reportComment: '今月は「渋谷 美容室」でTOP3を達成しました。縮毛矯正のキーワードも上昇傾向です。来月は口コミ返信の徹底で評価維持を狙います。', isDemo: true });
    // クライアント配布用アカウント
    await kvSet(`client_${DID}`, { storeId: DID, storeName: '【デモ】さくら美容室 渋谷店', password: 'demo1234', active: true, createdAt: now.toISOString(), isDemo: true });
    return res.json({ success: true, storeId: DID });
  }
  if (action === 'remove-demo' && req.method === 'POST') {
    const DID = 'demo-store';
    const now = new Date();
    const ym = now.toISOString().slice(0, 7);
    const prevYm = new Date(now.getFullYear(), now.getMonth() - 1, 1).toISOString().slice(0, 7);
    const stores = (await kvGet('admin_stores') || []).filter(s => s.storeId !== DID);
    await kvSet('admin_stores', stores);
    for (const k of [`knowledge_${DID}`, `rankings_${DID}`, `competitors_${DID}`, `comp_history_${DID}`, `review_stats_${DID}`, `survey_${DID}`, `client_${DID}`, `kpi_${DID}_${ym}`, `kpi_${DID}_${prevYm}`]) {
      await kvDel(k);
    }
    return res.json({ success: true });
  }

  // ── クライアント用レポートのPW発行（GBP管理店にも発行できる・監査#4） ──
  if (req.method === 'POST' && action === 'client-issue') {
    const { storeId, storeName, regenerate } = req.body || {};
    if (!storeId || !storeName) return res.status(400).json({ error: 'storeId・storeName必須' });
    const prev = await kvGet(`client_${storeId}`);
    const password = (!prev || regenerate) ? generatePassword() : prev.password;
    const rec = {
      storeId, storeName: String(storeName).slice(0, 120), password, active: true,
      createdAt: prev?.createdAt || new Date().toISOString(), issuedAt: new Date().toISOString(),
    };
    await kvSet(`client_${storeId}`, rec);
    return res.json({ success: true, storeId, password, existing: !!prev && !regenerate, loginUrl: `/report.html?store=${encodeURIComponent(storeId)}` });
  }

  // ── 企業ナレッジ（旧api/knowledge.jsを統合・Vercel関数枠を1つ回復） ──
  if (action === 'knowledge') {
    // 認証: Google連携(access_token) または メール＋パスワード(pw_session) のどちらでも可
    const _kc = parseCookies(req);
    if (!_kc.access_token && !_kc.pw_session) return res.status(401).json({ error: 'ログインが必要です' });
    const { locationId } = req.query;
    if (!locationId) return res.status(400).json({ error: 'locationId必須' });
    const kKey = `knowledge_${locationId}`;
    if (req.method === 'GET') {
      const data = await kvGet(kKey) || {
        storeName: '', category: '', address: '', phone: '', businessHours: '',
        description: '', strengths: '', services: '', targetCustomer: '',
        nearbyLandmarks: '', parking: '', keywords: ['', '', '', '', ''], updatedAt: null,
      };
      return res.json(data);
    }
    if (req.method === 'POST') {
      const body = req.body || {};
      body.updatedAt = new Date().toISOString();
      await kvSet(kKey, body);
      return res.json({ success: true });
    }
  }

  // ── AIプロンプトの追加指示（設定ページ・typeごとにKV保存→generate-contentが末尾付加） ──
  if (action === 'prompt-extra') {
    const ALLOWED = ['reply_positive', 'reply_negative', 'post', 'instagram_post', 'catchcopy', 'gbp_description', 'hp_content', 'product_desc', 'qa_generate', 'weekly_tasks', 'diagnosis', 'keyword_ideas'];
    if (req.method === 'GET') {
      const out = {};
      for (const t of ALLOWED) { const v = await kvGet(`prompt_extra_${t}`); if (v) out[t] = v; }
      return res.json({ extras: out, types: ALLOWED });
    }
    if (req.method === 'POST') {
      const { type: pType, text } = req.body || {};
      if (!ALLOWED.includes(pType)) return res.status(400).json({ error: '不明なtypeです' });
      const v = String(text || '').trim().slice(0, 1500);
      if (v) await kvSet(`prompt_extra_${pType}`, v);
      else await kvDel(`prompt_extra_${pType}`);
      return res.json({ success: true });
    }
  }

  // ── 通知メールのON/OFF（設定ページ）type=weekly(週次サマリー・既定)/tamper(改ざん検知) ──
  if (action === 'notify-pref') {
    const nType = (req.method === 'GET' ? req.query.type : (req.body || {}).type) || 'weekly';
    const nKey = nType === 'tamper' ? 'notify_tamper' : 'notify_weekly';
    if (req.method === 'GET') {
      const v = await kvGet(nKey);
      return res.json({ enabled: v !== false, available: !!process.env.RESEND_API_KEY });
    }
    if (req.method === 'POST') {
      await kvSet(nKey, !!(req.body || {}).enabled);
      return res.json({ success: true });
    }
  }

  // GET /api/admin?action=comp-history&storeId=xxx — 競合順位の自動記録履歴（fetch-rankが同時記録したもの）
  if (req.method === 'GET' && action === 'comp-history') {
    const { storeId } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const history = await kvGet(`comp_history_${storeId}`) || [];
    const competitors = await kvGet(`competitors_${storeId}`) || [];
    return res.json({ history, competitors });
  }

  // GET /api/admin?action=fetch-rank&keyword=新宿 カフェ&location=Shinjuku,Tokyo,Japan&ll=35.6,139.7,14z&store=店舗名(部分一致)&storeId=xxx
  // storeIdを渡すと、同じ検索結果から登録済み競合店舗の順位も同時記録する（追加APIリクエストなし＝枠を消費しない）
  // ll(座標)を渡すと店舗の実所在地を基準に計測でき精度が上がる（DataForSEO時は座標計測・SerpApi時は精密location併用）。
  if (req.method === 'GET' && action === 'fetch-rank') {
    const { keyword, location, ll, store, storeId } = req.query;
    if (!keyword || !store) return res.status(400).json({ error: 'keyword・store必須' });
    const provider = (process.env.RANK_PROVIDER || 'serpapi').toLowerCase();
    const useSerp = !(provider === 'dataforseo' && (process.env.DATAFORSEO_B64 || process.env.DATAFORSEO_LOGIN));
    // SerpApi時のみ月間上限ガード（DataForSEOは従量なので別管理）。上限到達で自動停止し課金枠突入を防ぐ。
    const ym = new Date().toISOString().slice(0, 7);
    const usedKey = `serpapi_usage_${ym}`;
    const used = await kvGet(usedKey) || 0;
    if (useSerp && used >= SERPAPI_LIMIT) return res.status(429).json({ error: `今月の順位取得上限（${SERPAPI_LIMIT}回）に達しました。来月リセットされます`, overLimit: true, used, limit: SERPAPI_LIMIT });
    try {
      // DataForSEOのGoogleマップは座標が実質必須。ll未指定なら店舗住所からgeocodeして補う（国レベルだと0件になる）。
      let _ll = ll;
      if (!_ll && !useSerp && storeId) {
        const _kn = await kvGet(`knowledge_${storeId}`) || {};
        const _geoQ = _kn.address || store;
        if (_geoQ) { const _g = await geocodeQuery(_geoQ); if (_g) _ll = `${_g.lat},${_g.lng},14z`; }
      }
      const { list, error, calls, _dbg } = await fetchLocalResults(keyword, { location, ll: _ll });
      if (useSerp && calls) await kvIncrBy(usedKey, calls); // アトミック加算（並行実行のアンダーカウント防止）
      else if (!useSerp && calls) await kvIncrBy(`dfs_usage_${ym}`, calls); // DataForSEO従量の使用数を計上
      if (error) return res.status(502).json({ error: error + '（検索地点は「市区,都道府県,Japan」の英語表記が確実。空欄でもキーワードに地域があれば取得できます）' });
      const target = _normName(store);
      let rank = null, matched = null;
      list.forEach((item, i) => {
        if (rank) return;
        const t = _normName(item.title);
        if (t && (t.includes(target) || target.includes(t))) { rank = item.position || (i + 1); matched = item.title; }
      });
      const top = list.slice(0, 20).map((item, i) => ({ position: item.position || (i + 1), title: item.title, rating: item.rating || null, reviews: item.reviews || null }));
      // ── 競合順位の同時記録（同じ検索結果を使うだけ＝枠を消費しない） ──
      const comps = storeId ? await recordCompRanks(storeId, keyword, rank, list, store) : null;
      return res.json({ keyword, location: location || null, rank, matched, found: rank !== null, top, comps, provider: useSerp ? 'serpapi' : 'dataforseo', checkedAt: new Date().toISOString() });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // ── 店舗への確認事項（店舗ごと）──
  // Web上の掲載が媒体間で矛盾していたり、そもそも情報が無い項目は、店に聞かないと確定できない。
  // それを人の記憶やチャットに置かず、店舗ごとにこのシステムで管理する（未確認のまま投稿・GBPに書かないためのゲート）。
  // ※ meo_memo（学習メモ）はコンテンツ生成が毎回読み込むため、そこに「要確認」を書くと投稿文に混入する。だから別キーにする。
  //   GET  → { items:[{id,q,why,field,status,answer,at,doneAt}] }
  //   POST → body{ items:[{q,why,field}] } で追加（既存は保持）／ body{ id, status:'done'|'open', answer } で更新
  //   DELETE → ?id= で削除
  if (action === 'confirm-items') {
    const { storeId } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const key = `confirm_items_${storeId}`;
    let list = (await kvGet(key)) || [];
    if (req.method === 'GET') {
      return res.json({ items: list, open: list.filter(x => x.status !== 'done').length });
    }
    if (req.method === 'POST') {
      const b = req.body || {};
      if (b.id) {
        // 1件の更新（回答を記録して確認済みにする）
        const it = list.find(x => x.id === b.id);
        if (!it) return res.status(404).json({ error: '該当なし' });
        if (b.status === 'done' || b.status === 'open') { it.status = b.status; it.doneAt = b.status === 'done' ? new Date().toISOString() : null; }
        if (typeof b.answer === 'string') it.answer = b.answer.slice(0, 500);
        await kvSet(key, list);
        return res.json({ success: true, item: it });
      }
      const add = Array.isArray(b.items) ? b.items : (b.q ? [b] : []);
      if (!add.length) return res.status(400).json({ error: 'items または q が必要' });
      for (const a of add) {
        const q = String(a.q || '').slice(0, 300);
        if (!q) continue;
        if (list.some(x => x.q === q)) continue; // 同じ質問を二重に積まない
        list.push({
          id: 'c' + Date.now().toString(36) + Math.floor(list.length).toString(36),
          q, why: String(a.why || '').slice(0, 300), field: String(a.field || '').slice(0, 40),
          status: 'open', answer: '', at: new Date().toISOString(), doneAt: null,
        });
      }
      if (list.length > 60) list = list.slice(-60);
      await kvSet(key, list);
      return res.json({ success: true, items: list, open: list.filter(x => x.status !== 'done').length });
    }
    if (req.method === 'DELETE') {
      const id = req.query.id;
      list = list.filter(x => x.id !== id);
      await kvSet(key, list);
      return res.json({ success: true, items: list });
    }
    return res.status(405).json({ error: 'method' });
  }

  // ── 確認事項の全店横断サマリー（どの店に何件残っているかを一覧で見る） ──
  if (req.method === 'GET' && action === 'confirm-items-all') {
    const managed = (await kvGet('managed_locations')) || [];
    const rows = [];
    for (const m of managed) {
      const sid = String(m.locId || '').replace(/\//g, '_');
      if (!sid) continue;
      const items = (await kvGet(`confirm_items_${sid}`)) || [];
      const open = items.filter(x => x.status !== 'done');
      if (open.length) rows.push({ storeId: sid, storeName: m.title || '', open: open.length, items: open.map(x => ({ id: x.id, q: x.q, field: x.field })) });
    }
    rows.sort((a, b) => b.open - a.open);
    return res.json({ stores: rows, totalOpen: rows.reduce((s, r) => s + r.open, 0) });
  }

  // ── 独自情報・学習メモ（店舗ごと）。全コンテンツ生成が毎回読み込む蓄積メモ ──
  if (action === 'meo-memo') {
    const { storeId } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const key = `meo_memo_${storeId}`;
    if (req.method === 'GET') return res.json({ memo: (await kvGet(key)) || '' });
    if (req.method === 'POST') {
      const memo = String((req.body || {}).memo || '').slice(0, 4000);
      await kvSet(key, memo);
      return res.json({ success: true });
    }
  }

  // ── 口コミ獲得の月間目標（店舗ごと）。ペース表示用の目標値のみ保持 ──
  if (action === 'review-goal') {
    const { storeId } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const key = `review_goal_${storeId}`;
    if (req.method === 'GET') return res.json({ goal: (await kvGet(key)) || 0 });
    if (req.method === 'POST') {
      const g = Math.max(0, Math.min(999, parseInt((req.body || {}).goal, 10) || 0));
      await kvSet(key, g);
      return res.json({ success: true, goal: g });
    }
  }

  // ── 月次レポート：対策前(baseline)スナップショット。先方報告で「対策前→現在」を出すため記憶する ──
  if (action === 'meo-baseline') {
    const { storeId } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const key = `meo_baseline_${storeId}`;
    if (req.method === 'GET') return res.json({ baseline: (await kvGet(key)) || null });
    if (req.method === 'POST') {
      const b = req.body || {};
      const num = v => (v == null || v === '' || isNaN(+v)) ? null : +v;
      const baseline = {
        capturedAt: new Date().toISOString(),
        month: String(b.month || '').slice(0, 7),
        avgRank: num(b.avgRank), top3: Number(b.top3) || 0, top10: Number(b.top10) || 0, out: Number(b.out) || 0, measured: Number(b.measured) || 0,
        reviewCount: num(b.reviewCount), rating: num(b.rating),
        insights: (b.insights && typeof b.insights === 'object') ? { impressions: Number(b.insights.impressions) || 0, calls: Number(b.insights.calls) || 0, directionRequests: Number(b.insights.directionRequests) || 0, websiteClicks: Number(b.insights.websiteClicks) || 0 } : null,
        ranksByKw: (b.ranksByKw && typeof b.ranksByKw === 'object') ? Object.fromEntries(Object.entries(b.ranksByKw).slice(0, 1000).map(([k, v]) => [String(k).slice(0, 80), num(v)])) : {},
        note: String(b.note || '').slice(0, 500),
      };
      await kvSet(key, baseline);
      return res.json({ success: true, baseline });
    }
  }

  // ── AIコンサル結果の保存（グレード推移履歴・使い捨て解消）。同日実行は上書き・最大24件 ──
  if (action === 'consul-log') {
    const { storeId } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const key = `consul_log_${storeId}`;
    if (req.method === 'GET') return res.json({ logs: (await kvGet(key)) || [] });
    if (req.method === 'POST') {
      const b = req.body || {};
      const entry = {
        date: String(b.date || '').slice(0, 10) || new Date().toISOString().slice(0, 10),
        score: typeof b.score==='number'&&Number.isFinite(b.score)?b.score:null,
        grade: String(b.grade || '').slice(0, 2),
        tasks: Array.isArray(b.tasks) ? b.tasks.slice(0, 6).map(t => String(t).slice(0, 120)) : [],
      };
      let logs = (await kvGet(key)) || [];
      logs = logs.filter(l => l.date !== entry.date); // 同日再実行は上書き
      logs.push(entry);
      logs.sort((a, b2) => String(a.date).localeCompare(String(b2.date)));
      if (logs.length > 24) logs = logs.slice(-24);
      await kvSet(key, logs);
      return res.json({ success: true, logs });
    }
  }

  // ── AIO診断スコアの履歴（URL別・前回比表示用）。診断の使い捨てを解消 ──
  if (action === 'aio-log') {
    const { storeId } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const key = `aio_log_${storeId}`;
    if (req.method === 'GET') return res.json({ logs: (await kvGet(key)) || [] });
    if (req.method === 'POST') {
      const b = req.body || {};
      const entry = { date: new Date().toISOString().slice(0, 10), url: String(b.url || '').slice(0, 300), score: Math.max(0, Math.min(100, parseInt(b.score, 10) || 0)) };
      let logs = (await kvGet(key)) || [];
      logs.push(entry);
      if (logs.length > 24) logs = logs.slice(-24);
      await kvSet(key, logs);
      return res.json({ success: true });
    }
  }

  // ── AIコンサル週次タスクの完了チェック（端末をまたいで共有。週キーで自動リセット） ──
  if (action === 'consul-done') {
    const { storeId, week } = req.query;
    if (!storeId || !week) return res.status(400).json({ error: 'storeId,week必須' });
    const key = `consul_done_${storeId}_${String(week).slice(0, 10)}`;
    if (req.method === 'GET') return res.json({ done: (await kvGet(key)) || [] });
    if (req.method === 'POST') {
      const arr = Array.isArray((req.body || {}).done) ? req.body.done.slice(0, 10).filter(n => Number.isInteger(n)||typeof n==='string'&&/^[a-zA-Z0-9_-]{1,80}$/.test(n)) : [];
      await kvSet(key, arr);
      return res.json({ success: true });
    }
  }

  // ── 口コミ分析(AI)の結果保存（使い捨て解消：次回表示時に前回の分析を出す） ──
  if (action === 'review-analysis') {
    const { storeId } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const key = `review_analysis_${storeId}`;
    if (req.method === 'GET') return res.json({ saved: (await kvGet(key)) || null });
    if (req.method === 'POST') {
      const text = String((req.body || {}).text || '').slice(0, 6000);
      await kvSet(key, { date: new Date().toISOString(), text });
      return res.json({ success: true });
    }
  }

  // ── 月次レポート：来月の施策計画（月ごと・編集可）。先方に「次に何をするか」を示す ──
  if (action === 'meo-report-plan') {
    const { storeId, month } = req.query;
    if (!storeId || !month) return res.status(400).json({ error: 'storeId,month必須' });
    const key = `meo_plan_${storeId}_${month}`;
    if (req.method === 'GET') return res.json({ plan: (await kvGet(key)) || '' });
    if (req.method === 'POST') {
      const plan = String((req.body || {}).plan || '').slice(0, 4000);
      await kvSet(key, plan);
      return res.json({ success: true });
    }
  }

  // ── HP(WordPress)連携：接続情報の保存／接続テスト／記事の投稿 ──
  // アプリケーションパスワードはサーバ側KV(wp_conn_${storeId})に保管。公開は承認制のため既定は下書き(draft)。
  if (action === 'wp-conn') {
    const { storeId } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const key = `wp_conn_${storeId}`;
    if (req.method === 'GET') {
      const c = (await kvGet(key)) || {};
      // アプリパスワードは返さない（設定済みか否か＋URL/ユーザー名だけ返す）
      return res.json({ connected: !!(c.siteUrl && c.appPassword), siteUrl: c.siteUrl || '', username: c.username || '' });
    }
    if (req.method === 'POST') {
      const b = req.body || {};
      const existing = (await kvGet(key)) || {};
      let siteUrl = String(b.siteUrl || '').trim().replace(/\s+/g, '').replace(/\/+$/, '');
      if (siteUrl && !/^https?:\/\//i.test(siteUrl)) siteUrl = 'https://' + siteUrl;
      let appPassword = String(b.appPassword || '').replace(/\s+/g, ''); // WordのアプリPWは空白区切り表示→詰める
      if (!appPassword && existing.appPassword) appPassword = existing.appPassword; // 空欄なら既存PWを維持（URL/ユーザー名だけ更新可）
      const conn = { siteUrl, username: String(b.username || '').trim(), appPassword };
      if (!conn.siteUrl || !conn.username || !conn.appPassword) return res.status(400).json({ error: 'サイトURL・ユーザー名・アプリケーションパスワードは必須です' });
      await kvSet(key, conn);
      return res.json({ success: true });
    }
    if (req.method === 'DELETE') { await kvDel(key); return res.json({ success: true }); }
    return res.status(405).json({ error: 'method' });
  }

  // 接続テスト（/wp-json/wp/v2/users/me を叩いて認証と権限を確認）
  if (action === 'wp-test') {
    const c = await kvGet(`wp_conn_${req.query.storeId}`);
    if (!c || !c.siteUrl) return res.status(400).json({ error: 'HP連携が未設定です' });
    try {
      const auth = Buffer.from(`${c.username}:${c.appPassword}`).toString('base64');
      const r = await fetch(`${c.siteUrl}/wp-json/wp/v2/users/me?context=edit`, { headers: { Authorization: `Basic ${auth}` } });
      const t = await r.text();
      if (!r.ok) return res.json({ ok: false, status: r.status, error: r.status === 401 ? 'ユーザー名またはアプリケーションパスワードが違います' : `接続失敗(${r.status})` });
      let u = {}; try { u = JSON.parse(t); } catch {}
      const caps = u.capabilities || {};
      // WPのcapabilitiesは付与された権限のみ列挙（Contributor等はpublish_posts自体が無い）→ true明示のときだけ公開可
      return res.json({ ok: true, name: u.name || u.slug || '', canPublish: caps.publish_posts === true });
    } catch (e) {
      return res.json({ ok: false, error: 'サイトに接続できません（URLとREST API有効化をご確認ください）' });
    }
  }

  // 記事投稿（既定=下書き。status=publish のときのみ公開＝承認制で明示指定）
  if (action === 'wp-publish' && req.method === 'POST') {
    const c = await kvGet(`wp_conn_${req.query.storeId}`);
    if (!c || !c.siteUrl) return res.status(400).json({ error: 'HP連携が未設定です' });
    const b = req.body || {};
    const title = String(b.title || '').trim();
    const content = String(b.content || '').trim();
    if (!title || !content) return res.status(400).json({ error: 'タイトルと本文が必要です' });
    const status = b.status === 'publish' ? 'publish' : 'draft';
    // メタ説明はexcerptに格納（多くのテーマ/SEOプラグインが説明文として利用）。スラッグ/カテゴリ/アイキャッチも任意で反映。
    const payload = { title, content, status };
    if (b.excerpt) payload.excerpt = String(b.excerpt).slice(0, 300);
    if (b.slug) payload.slug = String(b.slug).toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 80);
    if (Array.isArray(b.categories) && b.categories.length) payload.categories = b.categories.map(Number).filter(Boolean);
    if (b.featuredMediaId) { const fm = Number(b.featuredMediaId); if (fm) payload.featured_media = fm; }
    try {
      const auth = Buffer.from(`${c.username}:${c.appPassword}`).toString('base64');
      const r = await fetch(`${c.siteUrl}/wp-json/wp/v2/posts`, {
        method: 'POST',
        headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const t = await r.text();
      let d = {}; try { d = JSON.parse(t); } catch {}
      if (!r.ok) return res.status(r.status).json({ error: d.message || `投稿失敗(${r.status})` });
      // 投稿履歴を保存（言いっぱなし解消：HP SEOページに一覧表示。最大30件）
      try {
        const hk = `wp_history_${req.query.storeId}`;
        let hist = (await kvGet(hk)) || [];
        hist.unshift({ date: new Date().toISOString(), id: d.id, title: title.slice(0, 80), link: d.link || '', status: d.status });
        if (hist.length > 30) hist = hist.slice(0, 30);
        await kvSet(hk, hist);
      } catch (e) { /* 履歴保存失敗は投稿成功に影響させない */ }
      return res.json({ success: true, id: d.id, link: d.link, status: d.status, editLink: `${c.siteUrl}/wp-admin/post.php?post=${d.id}&action=edit` });
    } catch (e) {
      return res.status(502).json({ error: 'HP投稿に失敗しました: ' + e.message });
    }
  }

  // HP投稿履歴の取得（wp-publishが保存した一覧）
  if (action === 'wp-history' && req.method === 'GET') {
    const { storeId } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    return res.json({ history: (await kvGet(`wp_history_${storeId}`)) || [] });
  }

  // ── サイテーション掲載URLのNAP突合チェック（無料・素のfetchで電話/店名の実掲載を判定） ──
  // クライアントが5件ずつ分割して呼ぶ前提（Vercel 10s制限対策）。1リクエストあたり最大6件を並列fetch(各3秒timeout)。
  if (req.method === 'POST' && action === 'citation-verify') {
    const { storeId } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const cit = (await kvGet(`citation_${storeId}`)) || {};
    const nap = cit.nap || {};
    const phoneDigits = String(nap.phone || '').replace(/\D/g, '');
    const nameNorm = String(nap.name || '').replace(/\s+/g, '');
    if (!phoneDigits && !nameNorm) return res.status(400).json({ error: 'NAP情報（店舗名・電話番号）を先に保存してください' });
    const wanted = Array.isArray((req.body || {}).siteIds) ? req.body.siteIds : null;
    const targets = (cit.sites || [])
      .filter(s => s.listingUrl && /^https?:\/\//i.test(String(s.listingUrl)))
      .filter(s => !wanted || wanted.includes(s.id))
      .slice(0, 6);
    // 電話は「数字の間に区切り記号を許す」正規表現で照合（03-1234-5678 / 0312345678 / (03)1234 5678 すべて拾う）
    const phoneRe = phoneDigits ? new RegExp(phoneDigits.split('').join('[-‐－ー()（）\\s.]{0,2}')) : null;
    const results = await Promise.all(targets.map(async (s) => {
      try {
        const ctl = new AbortController();
        const tm = setTimeout(() => ctl.abort(), 3000);
        const r = await fetch(s.listingUrl, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; rakuraku-meo/1.0)' }, signal: ctl.signal, redirect: 'follow' });
        clearTimeout(tm);
        if (!r.ok) return { siteId: s.id, status: 'unreachable' };
        const html = String(await r.text()).slice(0, 900000);
        const phoneOk = !phoneRe || phoneRe.test(html);
        const nameOk = !nameNorm || html.replace(/\s+/g, '').includes(nameNorm);
        if (phoneOk && nameOk) return { siteId: s.id, status: 'ok' };
        // 両方とも見つからない＝JS描画/bot遮断の可能性が高い→不一致と断定せず手動確認へ
        if (!phoneOk && !nameOk) return { siteId: s.id, status: 'unreachable' };
        return { siteId: s.id, status: phoneOk ? 'name_missing' : 'phone_mismatch' };
      } catch (e) { return { siteId: s.id, status: 'unreachable' }; }
    }));
    return res.json({ results });
  }

  // WPのカテゴリ一覧（アイキャッチ/カテゴリ指定用）
  if (action === 'wp-terms') {
    const c = await kvGet(`wp_conn_${req.query.storeId}`);
    if (!c || !c.siteUrl) return res.status(400).json({ error: 'HP連携が未設定です' });
    try {
      const auth = Buffer.from(`${c.username}:${c.appPassword}`).toString('base64');
      const r = await fetch(`${c.siteUrl}/wp-json/wp/v2/categories?per_page=100&orderby=count&order=desc`, { headers: { Authorization: `Basic ${auth}` } });
      const t = await r.text(); let d = []; try { d = JSON.parse(t); } catch {}
      if (!r.ok) return res.status(r.status).json({ error: 'カテゴリの取得に失敗しました' });
      const categories = (Array.isArray(d) ? d : []).map(x => ({ id: x.id, name: x.name, count: x.count })).filter(x => x.id);
      return res.json({ categories });
    } catch (e) { return res.status(502).json({ error: 'カテゴリの取得に失敗しました' }); }
  }

  // 画像URLをWPメディアにアップロード→アイキャッチ用のmedia IDを返す
  if (action === 'wp-upload-media' && req.method === 'POST') {
    const c = await kvGet(`wp_conn_${req.query.storeId}`);
    if (!c || !c.siteUrl) return res.status(400).json({ error: 'HP連携が未設定です' });
    const url = String((req.body || {}).imageUrl || '').trim();
    if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: '画像URLが不正です' });
    try {
      const img = await fetch(url);
      if (!img.ok) return res.status(400).json({ error: '画像の取得に失敗しました' });
      const buf = Buffer.from(await img.arrayBuffer());
      if (buf.length > 8 * 1024 * 1024) return res.status(400).json({ error: '画像が大きすぎます（8MBまで）' });
      const ct = img.headers.get('content-type') || 'image/jpeg';
      const ext = ct.includes('png') ? 'png' : ct.includes('webp') ? 'webp' : 'jpg';
      const auth = Buffer.from(`${c.username}:${c.appPassword}`).toString('base64');
      const r = await fetch(`${c.siteUrl}/wp-json/wp/v2/media`, {
        method: 'POST',
        headers: { Authorization: `Basic ${auth}`, 'Content-Type': ct, 'Content-Disposition': `attachment; filename="featured-${new Date().getTime()}.${ext}"` },
        body: buf,
      });
      const t = await r.text(); let d = {}; try { d = JSON.parse(t); } catch {}
      if (!r.ok) return res.status(r.status).json({ error: d.message || 'アイキャッチのアップロードに失敗しました' });
      return res.json({ id: d.id, url: d.source_url });
    } catch (e) { return res.status(502).json({ error: 'アイキャッチのアップロードに失敗しました: ' + e.message }); }
  }

  // ── ジオコーディング（無料・Nominatim）：地名→座標＋候補。任意地点での順位計測に使う ──
  if (action === 'geocode') {
    const cands = await geocodeCandidates(req.query.q, 5);
    if (!cands.length) return res.status(404).json({ error: '地点が見つかりませんでした。別の言い方（例：新宿駅／渋谷区道玄坂／市区名）でお試しください', candidates: [] });
    return res.json({ ...cands[0], candidates: cands });
  }

  // ── 順位計測の基準地点（店舗ごと）。未設定なら店舗のGBP座標を使う（フロントで判定） ──
  if (action === 'rank-point') {
    const { storeId } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const key = `rank_point_${storeId}`;
    if (req.method === 'GET') return res.json({ point: (await kvGet(key)) || null });
    if (req.method === 'POST') {
      const b = req.body || {};
      const lat = Number(b.lat), lng = Number(b.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return res.status(400).json({ error: '座標が不正です' });
      await kvSet(key, { lat, lng, label: String(b.label || '').slice(0, 120) });
      return res.json({ success: true, point: { lat, lng, label: String(b.label || '').slice(0, 120) } });
    }
    if (req.method === 'DELETE') { await kvDel(key); return res.json({ success: true }); }
    return res.status(405).json({ error: 'method' });
  }

  // ── 簡易ジオグリッド：指定した地点ごとに順位を計測（自店の"場所による見え方"）──
  // 各地点＝SerpApi 1回。枠ガード必須（上限到達で停止）。自動では回さない（フロントの手動実行のみ）。
  // 地点は地名(新宿駅・相模原市中央区 等)でOK＝内部でジオコーディングし"その座標"から計測（google_maps）。
  if (req.method === 'GET' && action === 'geo-rank') {
    const { keyword, store, storeId } = req.query;
    const areas = String(req.query.areas || '').split('|').map(s => s.trim()).filter(Boolean).slice(0, 9);
    if (!keyword || !store || !areas.length) return res.status(400).json({ error: 'keyword・store・areas必須' });
    const provider = (process.env.RANK_PROVIDER || 'serpapi').toLowerCase();
    const useSerp = !(provider === 'dataforseo' && (process.env.DATAFORSEO_B64 || process.env.DATAFORSEO_LOGIN));
    const ym = new Date().toISOString().slice(0, 7);
    const usedKey = `serpapi_usage_${ym}`;
    let used = await kvGet(usedKey) || 0;
    if (useSerp && (SERPAPI_LIMIT - used) < areas.length) {
      return res.status(429).json({ error: `残り枠が不足しています（残り${Math.max(0, SERPAPI_LIMIT - used)}回／必要${areas.length}回）。来月リセットされます`, overLimit: true, remaining: Math.max(0, SERPAPI_LIMIT - used), need: areas.length });
    }
    const target = _normName(store);
    const results = [];
    for (const area of areas) {
      // 途中でも上限に達したら停止（再試行で1件2回呼ぶ場合があるため事前チェックだけに頼らない＝枠突入を防ぐ）
      if (useSerp && used >= SERPAPI_LIMIT) { results.push({ area, rank: null, error: '取得枠に達したため中断' }); continue; }
      try {
        // 地名を座標化して"その地点"から計測（google_maps）。座標化できなければ従来の地点文字列でフォールバック
        const geo = await geocodeQuery(area);
        const opts = geo ? { ll: `${geo.lat},${geo.lng},14z` } : { location: area };
        const { list, error, calls } = await fetchLocalResults(keyword, opts);
        if (useSerp && calls) { used = await kvIncrBy(usedKey, calls); } // アトミック加算（エラー時も消費分を計上・戻り値=真の合計で枠ガードが正確に）
        if (error) { results.push({ area, rank: null, error, point: geo ? { lat: geo.lat, lng: geo.lng } : null }); continue; }
        let rank = null;
        (list || []).forEach((item, i) => {
          if (rank) return;
          const t = _normName(item.title);
          if (t && (t.includes(target) || target.includes(t))) rank = item.position || (i + 1);
        });
        results.push({ area, rank, point: geo ? { lat: geo.lat, lng: geo.lng } : null, byCoord: !!geo });
      } catch (e) { results.push({ area, rank: null, error: e.message }); }
    }
    // 履歴に保存＋同一KWの前回結果を返す（エリア別の前回比表示用）。storeId無しは保存スキップ
    let prev = null;
    if (storeId) {
      try {
        const histKey = `geo_history_${storeId}`;
        let gh = (await kvGet(histKey)) || [];
        const sameKw = gh.filter(h => h.keyword === keyword);
        prev = sameKw.length ? sameKw[sameKw.length - 1] : null;
        gh.push({ date: new Date().toISOString().slice(0, 10), keyword, results: results.map(r => ({ area: r.area, rank: r.rank })) });
        if (gh.length > 12) gh = gh.slice(-12);
        await kvSet(histKey, gh);
      } catch (e) { /* 履歴保存失敗は結果返却を妨げない */ }
    }
    return res.json({ keyword, results, prev, used, limit: SERPAPI_LIMIT, remaining: Math.max(0, SERPAPI_LIMIT - used) });
  }

  // ── ダッシュボード全社集計（順位ロールアップ＋口コミ獲得KPI合計＋店舗別サマリー） ──
  // 競合ぐるっとMEOのダッシュボード相当。managed_locations＋手動store を横断集計。既存データのみ使用。
  if (req.method === 'GET' && action === 'dashboard') {
    const ym = jstMonth();
    const managed = await kvGet('managed_locations') || [];
    const manual = await kvGet('admin_stores') || [];
    // 集計対象の店舗リスト（managed GBP ＋ 手動登録）。storeIdはrankings/kpiのキーに合わせる。
    const stores = [];
    const seen = new Set();
    for (const m of managed) {
      const sid = String(m.locId || '').replace(/\//g, '_');
      if (!sid || seen.has(sid) || isDemo(m)) continue; seen.add(sid);
      stores.push({ storeId: sid, name: m.title || '店舗', company: m.company || m.title || m.clientName || '未分類' });
    }
    for (const s of manual) {
      const sid = s.storeId;
      if (!sid || seen.has(sid) || isDemo(s)) continue; seen.add(sid);
      stores.push({ storeId: sid, name: s.storeName || '店舗', company: s.storeName || '手動登録' });
    }

    let totalKw = 0, top3 = 0, top10 = 0, outRange = 0, upCount = 0, downCount = 0, filled = 0;
    const kpiSum = { scan: 0, survey: 0, ai: 0, click: 0, line: 0, mail: 0 };
    const kpiPrevSum = { scan: 0, survey: 0, ai: 0, click: 0, line: 0, mail: 0 };
    const perStore = [];
    const clients = new Set();

    // 店舗ごとのKV読み(rankings/kpi/leads)を並列化（直列N+1→並列でダッシュボード高速化）。集約は結果順で行い出力shapeは不変
    const prevYm = previousMonth(ym);
    const _storeResults = await Promise.all(stores.map(async (st) => {
      const rk = await kvGet(`rankings_${st.storeId}`) || { history: [], keywords: [] };
      const kws = (rk.keywords || []).filter(Boolean);
      const hist = [...(rk.history || [])].sort((a,b)=>String(a.date).localeCompare(String(b.date)));
      const last = hist[hist.length - 1] || null;
      const ranksArr = last ? (last.rankings || []) : [];
      const summary=rankSummary(kws,ranksArr);
      const {top3:s3,top10:s10,out:sOut,avgRank:avg,unknown,measured}=summary;
      const monthLast=m=>hist.filter(h=>(h.date||'').slice(0,7)===m).sort((a,b)=>String(a.date).localeCompare(String(b.date))).at(-1);
      const curEntry=monthLast(ym),prevEntry=monthLast(prevYm);
      // 新形式は観測時の語を保持。旧履歴は語集合を証明できないため比較を保留。
      const mapping=e=>e?.ranksByKw || (Array.isArray(e?.keywords)?Object.fromEntries(e.keywords.map((k,i)=>[k,e.rankings?.[i]])):{});
      const comparison=compareRankEntries(kws,prevEntry,curEntry);
      const mom=comparison.comparable?Math.round((comparison.base.avgRank-comparison.cur.avgRank)*10)/10:null;
      const inputThisMonth = hist.some(h => (h.date || '').slice(0, 7) === ym);
      let status = 'KW未登録';
      if (kws.length > 0) status = hist.length === 0 ? 'データなし' : (inputThisMonth ? '入力済み' : '未入力');
      const kpi = await kvGet(`kpi_${st.storeId}_${ym}`) || {};
      const kpiPrev = await kvGet(`kpi_${st.storeId}_${prevYm}`) || {};
      const leads = await kvGet(`leads_${st.storeId}`) || [];
      const mailCount = leads.filter(l => String(l.at || '').slice(0, 7) === ym).length;
      const mailPrev = leads.filter(l => String(l.at || '').slice(0, 7) === prevYm).length;
      return { st, kwCount: kws.length, s3, s10, sOut, avg, mom, unknown, measured, inputThisMonth, status, kpi, kpiPrev, mailCount, mailPrev, lastInput: last ? last.date : null };
    }));
    for (const r of _storeResults) {
      clients.add(r.st.company);
      totalKw += r.kwCount; top3 += r.s3; top10 += r.s10; outRange += r.sOut;
      if (r.mom != null) { if (r.mom > 0) upCount++; else if (r.mom < 0) downCount++; }
      if (r.inputThisMonth) filled++;
      kpiSum.scan += r.kpi.scan || 0; kpiSum.survey += r.kpi.survey || 0; kpiSum.ai += r.kpi.ai || 0;
      kpiSum.click += r.kpi.click || 0; kpiSum.line += r.kpi.line || 0;
      kpiSum.mail += r.mailCount;
      kpiPrevSum.scan += r.kpiPrev.scan || 0; kpiPrevSum.survey += r.kpiPrev.survey || 0; kpiPrevSum.ai += r.kpiPrev.ai || 0;
      kpiPrevSum.click += r.kpiPrev.click || 0; kpiPrevSum.line += r.kpiPrev.line || 0;
      kpiPrevSum.mail += r.mailPrev;
      perStore.push({
        storeId: r.st.storeId, name: r.st.name, company: r.st.company, status: r.status,
        kwCount: r.kwCount, top3: r.s3, top10: r.s10, out: r.sOut, avgRank: r.avg,
        mom: r.mom, lastInput: r.lastInput, unknown:r.unknown, measured:r.measured,
      });
    }

    return res.json({
      month: ym,
      rankNotice:'店舗ごとに異なる最終計測日時の参考値です。平均は順位が確認できた語のみ。欠測を圏外や改善として扱いません。',
      totals: {
        clients: clients.size, stores: stores.length, keywords: totalKw,
        top3, top10, outRange, upCount, downCount, unknown:perStore.reduce((n,s)=>n+s.unknown,0), measured:perStore.reduce((n,s)=>n+s.measured,0),
        filled, unfilled: stores.length - filled,
        top3Pct: totalKw ? Math.round((top3 / totalKw) * 100) : 0,
        top10Pct: totalKw ? Math.round((top10 / totalKw) * 100) : 0,
      },
      kpi: kpiSum,
      kpiPrev: kpiPrevSum,
      perStore,
    });
  }

  // ── 順位取得 ──
  if (req.method === 'GET' && action === 'rankings') {
    const { storeId } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const data = await kvGet(`rankings_${storeId}`) || { history: [], keywords: [] };
    return res.json(data);
  }

  // ── 順位保存 ──
  if (req.method === 'POST' && action === 'rankings') {
    const { keywords, rankings, date } = req.body;
    const storeId = req.query.storeId || req.body.storeId; // クエリ・body両対応
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const existing = await kvGet(`rankings_${storeId}`) || { history: [], keywords: [] };
    // 計測日は指定があればそれを使う（一括順位入力）。無ければ本日。
    const useDate = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? date : new Date().toISOString().split('T')[0];
    if (!Array.isArray(keywords) || !Array.isArray(rankings) || keywords.length!==rankings.length || keywords.length>1000 || new Set(keywords).size!==keywords.length || keywords.some(k=>typeof k!=='string'||!k.trim()||k.length>200) || rankings.some(v=>v!==null && !(Number.isInteger(v)&&v>0))) return res.status(400).json({error:'キーワードと順位の形式を確認してください'});
    const entry = { date: useDate, keywords:[...keywords], rankings, ranksByKw:Object.fromEntries(keywords.map((k,i)=>[k,rankings[i]])), recordedAt: new Date().toISOString() };
    const idx = existing.history.findIndex(h => h.date === entry.date);
    if (idx >= 0) existing.history[idx] = entry;
    else existing.history.push(entry);
    existing.history.sort((a, b) => String(a.date).localeCompare(String(b.date))); // 日付昇順（過去日入力に対応）
    if (existing.history.length > 60) existing.history = existing.history.slice(-60);
    if (Array.isArray(keywords)) existing.keywords = keywords;
    await kvSet(`rankings_${storeId}`, existing);
    return res.json({ success: true });
  }

  // ── キーワード追加（メタ付き：計測地域/分類/優先度/メモ/有効） ──
  // 対策キーワードのメタは rankings_ オブジェクト内 meta{ keyword: {...} } に保持。
  // 順位履歴(history[].rankings[]) は keywords[] に index対応するモデルを維持する。
  if (req.method === 'POST' && action === 'kw-add') {
    const storeId = req.query.storeId || req.body.storeId;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const { keyword, area, category, priority, memo, enabled } = req.body;
    const kw = String(keyword || '').trim();
    if (!kw) return res.status(400).json({ error: 'keyword必須' });
    const ex = await kvGet(`rankings_${storeId}`) || { history: [], keywords: [] };
    ex.keywords = ex.keywords || []; ex.meta = ex.meta || {};
    const exists = ex.keywords.includes(kw);
    if (!exists) ex.keywords.push(kw);
    // 既存キーワードの場合は手動設定(area/category/priority/memo/enabled)を勝手に潰さない
    if (!exists || !ex.meta[kw]) {
      ex.meta[kw] = { area: area || '', category: category || '', priority: priority || '', memo: memo || '', enabled: enabled !== false };
    }
    await kvSet(`rankings_${storeId}`, ex);
    return res.json({ success: true, duplicated: exists });
  }

  // ── キーワード編集（改名しても同indexを保持し順位履歴の整合を維持） ──
  if (req.method === 'POST' && action === 'kw-edit') {
    const storeId = req.query.storeId || req.body.storeId;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const { oldKeyword, keyword, area, category, priority, memo, enabled } = req.body;
    const oldk = String(oldKeyword || '').trim(), newk = String(keyword || '').trim();
    if (!newk) return res.status(400).json({ error: 'keyword必須' });
    const ex = await kvGet(`rankings_${storeId}`) || { history: [], keywords: [] };
    ex.keywords = ex.keywords || []; ex.meta = ex.meta || {};
    // 別indexに既存の名前へ改名するとkeywordsが重複しindex対応が崩れる→拒否
    if (newk !== oldk && ex.keywords.some((k, ix) => k === newk && ix !== ex.keywords.indexOf(oldk))) {
      return res.status(409).json({ error: 'そのキーワードは既に登録されています' });
    }
    const i = ex.keywords.indexOf(oldk);
    if (i >= 0) ex.keywords[i] = newk;
    else if (!ex.keywords.includes(newk)) ex.keywords.push(newk);
    if (oldk && oldk !== newk && ex.meta[oldk]) delete ex.meta[oldk];
    ex.meta[newk] = { area: area || '', category: category || '', priority: priority || '', memo: memo || '', enabled: enabled !== false };
    await kvSet(`rankings_${storeId}`, ex);
    return res.json({ success: true });
  }

  // ── キーワード削除（keywords＋全履歴の同indexを除去して整合を保つ） ──
  if (req.method === 'POST' && action === 'kw-del') {
    const storeId = req.query.storeId || req.body.storeId;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const kw = String(req.body.keyword || '').trim();
    const ex = await kvGet(`rankings_${storeId}`) || { history: [], keywords: [] };
    const i = (ex.keywords || []).indexOf(kw);
    if (i >= 0) {
      ex.keywords.splice(i, 1);
      (ex.history || []).forEach(h => { if (Array.isArray(h.rankings)) h.rankings.splice(i, 1); });
    }
    if (ex.meta && ex.meta[kw]) delete ex.meta[kw];
    await kvSet(`rankings_${storeId}`, ex);
    return res.json({ success: true });
  }

  // ══ Notion連携（登録店舗・企業ナレッジをNotionデータベースに反映） ══
  // 設定はenv(NOTION_TOKEN/NOTION_DB_ID)優先、無ければKV(notion_config)。トークンは秘匿のため返さない。
  const notionCfg = async () => {
    const kv = await kvGet('notion_config') || {};
    return { token: process.env.NOTION_TOKEN || kv.token || '', dbId: process.env.NOTION_DB_ID || kv.dbId || '' };
  };
  if (action === 'notion-config') {
    if (req.method === 'GET') {
      const c = await notionCfg();
      return res.json({ configured: !!(c.token && c.dbId), hasToken: !!c.token, hasDb: !!c.dbId, envManaged: !!(process.env.NOTION_TOKEN) });
    }
    if (req.method === 'POST') {
      if (process.env.NOTION_TOKEN) return res.status(400).json({ error: 'Notion設定はVercel環境変数で管理されています（画面からの変更は不可）' });
      const { token, dbId } = req.body || {};
      const cur = await kvGet('notion_config') || {};
      const next = { token: (token || '').trim() || cur.token || '', dbId: (dbId || '').trim() || cur.dbId || '' };
      if (!next.token || !next.dbId) return res.status(400).json({ error: 'Integrationトークンとデータベースidの両方が必要です' });
      await kvSet('notion_config', next);
      return res.json({ success: true, configured: true });
    }
  }
  if (req.method === 'POST' && action === 'notion-sync') {
    const c = await notionCfg();
    if (!c.token || !c.dbId) return res.status(400).json({ error: 'Notionが未設定です（設定でIntegrationトークンとデータベースidを保存してください）', notConfigured: true });
    const storeId = req.query.storeId || req.body.storeId;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const k = await kvGet(`knowledge_${storeId}`) || {};
    const rk = await kvGet(`rankings_${storeId}`) || {};
    const kws = (rk.keywords || []).filter(Boolean);
    const name = k.storeName || req.body.storeName || '店舗';
    const NHEAD = { Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json', 'Notion-Version': '2022-06-28' };
    const rt = (t) => [{ type: 'text', text: { content: String(t || '').slice(0, 1900) } }];
    const para = (label, val) => val ? ({ object: 'block', type: 'paragraph', paragraph: { rich_text: rt(`${label}：${val}`) } }) : null;
    const children = [
      para('業種', k.category), para('住所', [k.postalCode, k.address].filter(Boolean).join(' ')),
      para('電話', k.phone), para('営業時間', k.businessHours), para('定休日', k.closedDays),
      para('対策キーワード', kws.join('、')), para('強み・特徴', k.strengths),
      para('専門性・実績(E-E-A-T)', k.expertise), para('サービス・メニュー', k.services),
      para('対応エリア', k.serviceArea), para('ターゲット', k.targetCustomer),
      para('WebサイトURL', k.website), para('storeId', storeId),
    ].filter(Boolean);
    try {
      // upsert: KVに保存したページIDがあれば旧ページをアーカイブして作り直す（内容を最新に）
      const prevId = (await kvGet(`notion_page_${storeId}`)) || null;
      if (prevId) { try { await fetch(`https://api.notion.com/v1/pages/${prevId}`, { method: 'PATCH', headers: NHEAD, body: JSON.stringify({ archived: true }) }); } catch (e) {} }
      const body = { parent: { database_id: c.dbId }, properties: { title: { title: rt(name) } }, children };
      const r = await fetch('https://api.notion.com/v1/pages', { method: 'POST', headers: NHEAD, body: JSON.stringify(body) });
      const d = await r.json();
      if (d.object === 'error') return res.status(400).json({ error: 'Notion: ' + (d.message || 'エラー') + '（データベースにタイトル列があり、Integrationがそのdbに共有(接続)されているか確認してください）' });
      if (d.id) await kvSet(`notion_page_${storeId}`, d.id);
      return res.json({ success: true, url: d.url || '', pageId: d.id || '' });
    } catch (e) {
      return res.status(500).json({ error: 'Notion同期に失敗: ' + e.message });
    }
  }

  // ── 単一キーワードの順位入力（その日付エントリの該当indexだけ更新） ──
  if (req.method === 'POST' && action === 'rank-input') {
    const storeId = req.query.storeId || req.body.storeId;
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const { keyword, date, rank } = req.body;
    const kw = String(keyword || '').trim();
    if (!kw) return res.status(400).json({ error: 'keyword必須' });
    const ex = await kvGet(`rankings_${storeId}`) || { history: [], keywords: [] };
    ex.keywords = ex.keywords || [];
    let i = ex.keywords.indexOf(kw);
    if (i < 0) { ex.keywords.push(kw); i = ex.keywords.length - 1; }
    const useDate = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? date : new Date().toISOString().split('T')[0];
    let entry = ex.history.find(h => h.date === useDate);
    if (!entry) { entry = { date: useDate, rankings: [], recordedAt: new Date().toISOString() }; ex.history.push(entry); }
    entry.rankings = entry.rankings || [];
    const v = parseInt(rank, 10);
    entry.rankings[i] = (Number.isFinite(v) && v >= 1) ? v : null; // 空欄/非数値＝圏外＝null
    entry.recordedAt = new Date().toISOString();
    ex.history.sort((a, b) => String(a.date).localeCompare(String(b.date)));
    if (ex.history.length > 60) ex.history = ex.history.slice(-60);
    await kvSet(`rankings_${storeId}`, ex);
    return res.json({ success: true });
  }

  // ── GBP投稿（キャンペーン/告知/認知）──
  // api/posts.js は summary と callToAction しか送れず、OFFER/EVENT に必要な event・offer を組めない。
  // posts.js はInstagram審査中で不可侵なので、こちら側に別エンドポイントを用意する。
  // body: { locationName|storeId, topicType:'STANDARD'|'EVENT'|'OFFER'|'ALERT', summary,
  //         callToActionType?, callToActionUrl?, mediaUrl?,
  //         title?, startDate?'YYYY-MM-DD', endDate?, couponCode?, redeemOnlineUrl?, termsConditions?, dryRun? }
  // ※ EVENT/OFFER は title と期間（schedule）が必須。OFFERはCTAを付けられない（Googleの仕様）。
  if (req.method === 'POST' && action === 'gbp-post') {
    const b = req.body || {};
    let locationName = b.locationName || '';
    let token = await getMasterToken();
    if (!locationName && b.storeId) {
      const m = ((await kvGet('managed_locations')) || []).find(x => String(x.locId || '').replace(/\//g, '_') === b.storeId || x.storeId === b.storeId);
      if (m) { locationName = m.locationName || m.locId || ''; if (m.storeId) token = (await getAccessToken(m.storeId)) || token; }
    }
    if (!locationName) return res.status(400).json({ error: 'locationName不明' });
    if (!token) return res.status(401).json({ error: 'GBP未連携' });
    // 停止中の店には投稿しない（麻辣王酒場など・社長指示 2026-10-06）
    {
      const lid = _lidOf(b.storeId || locationName);
      const paused = lid && ((await kvGet('meo_paused_stores')) || []).find(x => x.lid === lid);
      if (paused) return res.status(423).json({ error: `${paused.title || 'この店舗'}は更新停止中です`, paused: true });
    }
    const topicType = ['STANDARD', 'EVENT', 'OFFER', 'ALERT'].includes(b.topicType) ? b.topicType : 'STANDARD';
    // ★送信口の最終ガード（社長指示 2026-10-07）：絵文字・【見出し】・住所貼付を公開前に除去
    const { sanitizePostText } = await import('./_post_sanitize.js');
    const summary = sanitizePostText(b.summary, b.storeName || '').slice(0, 1500);
    if (!summary) return res.status(400).json({ error: 'summary必須' });

    const body = { topicType, summary, languageCode: 'ja' };
    if (topicType === 'EVENT' || topicType === 'OFFER') {
      const title = String(b.title || '').slice(0, 58);
      if (!title) return res.status(400).json({ error: 'EVENT/OFFERはtitle必須（58文字以内）' });
      const toDate = (s) => {
        const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
        return m ? { year: +m[1], month: +m[2], day: +m[3] } : null;
      };
      const sd = toDate(b.startDate), ed = toDate(b.endDate);
      if (!sd || !ed) return res.status(400).json({ error: 'EVENT/OFFERはstartDate・endDate必須（YYYY-MM-DD）' });
      body.event = { title, schedule: { startDate: sd, endDate: ed } };
    }
    if (topicType === 'OFFER') {
      const offer = {};
      if (b.couponCode) offer.couponCode = String(b.couponCode).slice(0, 58);
      if (b.redeemOnlineUrl) offer.redeemOnlineUrl = String(b.redeemOnlineUrl);
      if (b.termsConditions) offer.termsConditions = String(b.termsConditions).slice(0, 1000);
      if (Object.keys(offer).length) body.offer = offer;
      // OFFERはCTAを併用できない（Googleが拒否する）ため付けない
    } else if (b.callToActionType) {
      body.callToAction = { actionType: b.callToActionType, url: b.callToActionUrl || '' };
    }
    if (b.mediaUrl && /^https?:\/\//i.test(b.mediaUrl)) body.media = [{ mediaFormat: 'PHOTO', sourceUrl: b.mediaUrl }];

    if (b.dryRun) return res.json({ dryRun: true, locationName, body });
    try {
      const r = await fetch(`https://mybusiness.googleapis.com/v4/${locationName}/localPosts`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const d = await r.json();
      if (d.error) return res.status(502).json({ error: d.error.message, code: d.error.code });
      return res.json({ success: true, name: d.name, state: d.state, searchUrl: d.searchUrl || '' });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }

  // ── GBPカテゴリ検索（categoryId= "categories/gcid:xxx" を取得） ──
  if (req.method === 'GET' && action === 'gbp-categories') {
    const q = String(req.query.q || '').trim();
    if (!q) return res.status(400).json({ error: 'q必須（例: 中華料理）' });
    const token = await getMasterToken();
    if (!token) return res.status(401).json({ error: 'GBP未連携' });
    try {
      const params = new URLSearchParams({ regionCode: 'JP', languageCode: 'ja', view: 'BASIC', filter: `displayName=${q}`, pageSize: '20' });
      const r = await fetch(`https://mybusinessbusinessinformation.googleapis.com/v1/categories?${params.toString()}`, { headers: { Authorization: `Bearer ${token}` } });
      const d = await r.json();
      if (d.error) return res.status(502).json({ error: d.error.message || 'カテゴリ検索失敗', code: d.error.code });
      return res.json({ categories: (d.categories || []).map(c => ({ id: c.name, displayName: c.displayName })) });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }

  // ── GBP現在の店舗情報を取得（カテゴリID付き。更新前の確認用） ──
  // ── グリッド計測（面で測る） ──
  // GET /api/admin?action=grid&storeId=xxx&keyword=池袋 整体[&n=5&step=400][&run=1]
  //   run無し … 保存済みの結果と履歴を返す（無料・読み取りのみ）
  //   run=1   … 実際に測る。n×n地点ぶんのAPIコールを使うので、必ず見積りを返してから回る。
  //
  // なぜ面で測るか：Googleの順位は「関連性・距離・知名度」で決まるとGoogle公式に書いてある。
  //   距離が入っている以上、検索した人の場所で順位が変わる。1地点では「どこまで届いているか」が出ない。
  //   米国1,100社・225地点の実測では、自店の場所で1位なのは56%、1マイル離れると平均8位まで落ちる。
  //
  // 出すのは2つだけ。SoLV（上位3位に入った地点の割合）と全地点の平均順位。
  //   他社が出すARP等は計算式が公開されておらず再現できないので使わない。
  // ★この数字を先方に「順位」として出さない。ズームで変わる。社内で上下の変化を見る用。
  if (req.method === 'GET' && action === 'grid') {
    const storeId = req.query.storeId || '';
    const keyword = String(req.query.keyword || '').trim();
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const histKey = `grid_${storeId}`;
    const hist = await kvGet(histKey) || [];

    if (req.query.run !== '1') {
      const forKw = keyword ? hist.filter(h => h.keyword === keyword) : hist;
      return res.json({ storeId, keyword: keyword || null, count: forKw.length, history: forKw.slice(-24), latest: forKw[forKw.length - 1] || null });
    }
    if (!keyword) return res.status(400).json({ error: 'keyword必須' });

    // 格子の大きさ。既定は5×5・400m間隔＝1辺1.6kmの範囲を25地点で見る。
    const n = Math.min(7, Math.max(3, Number(req.query.n) || 5));
    const stepM = Math.min(1500, Math.max(100, Number(req.query.step) || 400));
    const need = n * n;

    // 計測地点の中心＝店の座標。rank_point があればそれ、無ければ住所をgeocode。
    let center = await kvGet(`rank_point_${storeId}`);
    if (!center || !Number.isFinite(center.lat)) {
      const managed = await kvGet('managed_locations') || [];
      const m = managed.find(x => String(x.locId || '').replace(/\//g, '_') === storeId || x.storeId === storeId);
      const g = m ? await geocodeQuery(m.address || m.title || '') : null;
      if (g) center = { lat: g.lat, lng: g.lng };
    }
    if (!center || !Number.isFinite(center.lat)) return res.status(400).json({ error: '計測地点が決まっていません。先に計測地点を設定してください' });

    // ── 費用のガード。回る前に必ず残りを確認する ──
    const ym2 = new Date().toISOString().slice(0, 7);
    const provider2 = (process.env.RANK_PROVIDER || 'serpapi').toLowerCase();
    const useDfs = provider2 === 'dataforseo' && (process.env.DATAFORSEO_B64 || process.env.DATAFORSEO_LOGIN);
    const limitKey = useDfs ? `dfs_usage_${ym2}` : `serpapi_usage_${ym2}`;
    const limit = useDfs ? (Math.max(1, parseInt(process.env.DATAFORSEO_MONTHLY_LIMIT, 10) || 5000)) : SERPAPI_LIMIT;
    let used2 = await kvGet(limitKey) || 0;
    // グリッドは1回で25コール使う。毎日の順位計測を食い潰さないよう、月枠の3割までに抑える。
    const gridCap = Math.floor(limit * 0.3);
    const gridUsedKey = `grid_usage_${ym2}`;
    const gridUsed = await kvGet(gridUsedKey) || 0;
    if (gridUsed + need > gridCap)
      return res.status(429).json({ error: `グリッド計測の今月の枠に達しました（今月${gridUsed}／上限${gridCap}コール）。毎日の順位計測を残すための上限です`, gridUsed, gridCap, need });
    if (used2 + need > limit)
      return res.status(429).json({ error: `今月の残りが足りません（残り${Math.max(0, limit - used2)}／必要${need}）`, remaining: Math.max(0, limit - used2), need });

    // n×n の格子を作る。中心が店。
    const half = (n - 1) / 2;
    const dLat = stepM / 111320;                                            // 緯度1度 ≒ 111.32km
    const dLng = stepM / (111320 * Math.cos(center.lat * Math.PI / 180));   // 経度は緯度で縮む
    const pts = [];
    for (let r = -half; r <= half; r++) for (let c = -half; c <= half; c++)
      pts.push({ row: r + half, col: c + half, lat: center.lat + r * dLat, lng: center.lng + c * dLng, distM: Math.round(Math.hypot(r * stepM, c * stepM)) });

    const managed2 = await kvGet('managed_locations') || [];
    const mm = managed2.find(x => String(x.locId || '').replace(/\//g, '_') === storeId || x.storeId === storeId);
    const selfName = String(req.query.store || (mm && mm.title) || '');
    const target = _normName(selfName);
    const results = [];
    let calls = 0;
    // 5地点ずつ。1回の関数実行が60秒を超えないようにする。
    for (let i = 0; i < pts.length; i += 5) {
      const chunk = pts.slice(i, i + 5);
      const rs = await Promise.all(chunk.map(async (pt) => {
        try {
          const { list, error, calls: c } = await fetchLocalResults(keyword, { ll: `${pt.lat},${pt.lng},14z` });
          return { pt, list, error, c: c || 0 };
        } catch (e) { return { pt, error: e.message, c: 1 }; }
      }));
      for (const r of rs) {
        calls += r.c;
        if (r.error) { results.push({ ...r.pt, rank: null, error: r.error }); continue; }
        let rank = null;
        (r.list || []).forEach((item, idx) => {
          if (rank) return;
          const t = _normName(item.title);
          if (t && target && (t.includes(target) || target.includes(t))) rank = item.position || (idx + 1);
        });
        results.push({ ...r.pt, rank, total: (r.list || []).length });
      }
    }
    if (calls) used2 = await kvIncrBy(limitKey, calls);
    await kvIncrBy(gridUsedKey, calls);

    const got = results.filter(x => !x.error);
    const ranked = got.filter(x => Number.isFinite(x.rank));
    const rec = {
      date: new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10),
      keyword, grid: { n, stepM, zoom: 14 }, center,
      // SoLV＝上位3位に入った地点の割合。面でどこまで届いているかを1つの数字にしたもの。
      solv3: got.length ? Number((ranked.filter(x => x.rank <= 3).length / got.length * 100).toFixed(1)) : null,
      top10Pct: got.length ? Number((ranked.filter(x => x.rank <= 10).length / got.length * 100).toFixed(1)) : null,
      avgRank: ranked.length ? Number((ranked.reduce((s2, x) => s2 + x.rank, 0) / ranked.length).toFixed(1)) : null,
      measured: got.length, failed: results.length - got.length, calls,
      results,
    };
    hist.push(rec);
    while (hist.length > 48) hist.shift();
    await kvSet(histKey, hist);
    // 同じキーワードの前回と比べる（上下が分かるようにする）
    const same = hist.filter(h => h.keyword === keyword);
    const prev = same.length > 1 ? same[same.length - 2] : null;
    return res.json({
      storeId, ...rec,
      prev: prev ? { date: prev.date, solv3: prev.solv3, avgRank: prev.avgRank } : null,
      monthUsed: (await kvGet(gridUsedKey)) || calls, monthCap: gridCap,
      note: 'この数字を先方に順位として出さない。ズームで変わるため、社内で上下を見る用',
    });
  }

  // ── GBPの実績（表示・電話・ルート・サイト。読み取りのみ） ──
  // GET /api/admin?action=performance&storeId=xxx[&months=6]
  // Googleが返す実数だけを出す。順位と違ってズームや地点で変わらないので、先方に出せるのはこちら。
  // 前年同期比も返す。季節の波を効果と取り違えないため、比べるのは常に前年の同じ期間。
  if (req.method === 'GET' && action === 'performance') {
    const storeId = req.query.storeId || '';
    const managed = await kvGet('managed_locations') || [];
    const m = managed.find((x) => String(x.locId || '').replace(/\//g, '_') === storeId || x.storeId === storeId);
    const name = req.query.locationName || (m && (m.locId || m.locationName)) || '';
    const lid = String(name).match(/locations\/([^/]+)/)?.[1];
    if (!lid) return res.status(400).json({ error: 'storeId か locationName が必要' });
    const token = (m && m.storeId ? (await getAccessToken(m.storeId)) : null) || await getMasterToken();
    if (!token) return res.status(401).json({ error: 'GBP未連携' });
    const perf = await fetchPerf(lid, token);
    const MAPS = ['BUSINESS_IMPRESSIONS_DESKTOP_MAPS', 'BUSINESS_IMPRESSIONS_MOBILE_MAPS'];
    const SRCH = ['BUSINESS_IMPRESSIONS_DESKTOP_SEARCH', 'BUSINESS_IMPRESSIONS_MOBILE_SEARCH'];
    const sum = (a, b, keys) => Object.entries(perf.daily || {})
      .filter(([d]) => d >= a && d <= b)
      .reduce((s2, [, v]) => s2 + keys.reduce((t, k) => t + (v[k] || 0), 0), 0);
    const back = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
    const months = Math.min(18, Math.max(1, Number(req.query.months) || 6));
    const A = back(months * 30 + 14), B = back(14);   // 直近14日はGoogleの集計が遅れるので外す
    const ly = (d) => `${Number(d.slice(0, 4)) - 1}${d.slice(4)}`;
    const pack = (keys) => {
      const now = sum(A, B, keys), prev = sum(ly(A), ly(B), keys);
      // 母数が小さいと率が暴れる。前年が30未満のときは率を出さない。
      return { now, lastYear: prev, yoyPct: prev >= 30 ? Number(((now / prev - 1) * 100).toFixed(1)) : null };
    };
    // 月ごとの推移（グラフ用）
    const monthly = {};
    for (const [d, v] of Object.entries(perf.daily || {})) {
      const ym = d.slice(0, 7);
      const t = (monthly[ym] = monthly[ym] || { maps: 0, search: 0, calls: 0, directions: 0, website: 0 });
      t.maps += MAPS.reduce((s2, k) => s2 + (v[k] || 0), 0);
      t.search += SRCH.reduce((s2, k) => s2 + (v[k] || 0), 0);
      t.calls += v.CALL_CLICKS || 0;
      t.directions += v.BUSINESS_DIRECTION_REQUESTS || 0;
      t.website += v.WEBSITE_CLICKS || 0;
    }
    return res.json({
      storeId, locationName: name, period: { from: A, to: B, months },
      maps: pack(MAPS), search: pack(SRCH),
      calls: pack(['CALL_CLICKS']), directions: pack(['BUSINESS_DIRECTION_REQUESTS']), website: pack(['WEBSITE_CLICKS']),
      actions: pack(['CALL_CLICKS', 'BUSINESS_DIRECTION_REQUESTS', 'WEBSITE_CLICKS']),
      monthly: Object.fromEntries(Object.entries(monthly).sort()),
      note: '直近14日はGoogleの集計が遅れるため除いてある。前年の実数が30未満の指標は率を出さない',
    });
  }

  // ── 競合との差（読み取りのみ・追加APIコストなし） ──
  // GET /api/admin?action=comp-gap&storeId=xxx
  // 順位を測ったときに同じSERPから拾っておいた競合の評価・口コミ数と、自店を並べる。
  // 出すもの：自店の順位と、上に居る競合が何を持っているか。「あとどれだけ足せば並ぶか」。
  // ★「これを足せば上がる」とは言えない（相関であって因果ではない）。差を数字で見せるまで。
  if (req.method === 'GET' && action === 'comp-gap') {
    const storeId = req.query.storeId || '';
    if (!storeId) return res.status(400).json({ error: 'storeId必須' });
    const comps = await kvGet(`competitors_${storeId}`) || [];
    const hist = await kvGet(`comp_history_${storeId}`) || [];
    if (!hist.length) return res.json({ storeId, keywords: [], note: '競合の記録がまだありません。順位計測が1回走ると記録されます' });
    const nameOf = Object.fromEntries(comps.map(c => [c.id, c.name]));
    // キーワードごとに最新の記録を取る
    const latest = {};
    for (const h of hist) {
      if (!latest[h.keyword] || h.date > latest[h.keyword].date) latest[h.keyword] = h;
    }
    const out = Object.values(latest).map(h => {
      const rows = (h.comps || [])
        .filter(c => c.rank != null)
        .map(c => ({ name: nameOf[c.id] || c.id, rank: c.rank, rating: c.rating, reviews: c.reviews }))
        .sort((a, b) => a.rank - b.rank);
      // 自店より上に居る競合だけを「追う相手」として見る
      const above = h.self != null ? rows.filter(r => r.rank < h.self) : rows;
      const nums = (k) => above.map(r => r[k]).filter(v => Number.isFinite(v));
      const med = (a) => { if (!a.length) return null; const b = [...a].sort((x, y) => x - y); const m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
      const medRv = med(nums('reviews')), medRt = med(nums('rating'));
      return {
        keyword: h.keyword, date: h.date,
        self: { rank: h.self, rating: h.selfRating ?? null, reviews: h.selfReviews ?? null },
        above: above.length,
        competitors: rows,
        gap: {
          // 自店より上に居る店の中央値との差。足りない分だけを出す（既に上回っていたら0）
          reviews: (medRv != null && Number.isFinite(h.selfReviews)) ? Math.max(0, medRv - h.selfReviews) : null,
          reviewsMedianAbove: medRv,
          rating: (medRt != null && Number.isFinite(h.selfRating)) ? Number((medRt - h.selfRating).toFixed(2)) : null,
          ratingMedianAbove: medRt,
        },
      };
    }).sort((a, b) => (a.self.rank ?? 999) - (b.self.rank ?? 999));
    return res.json({ storeId, competitors: comps.length, autoRegistered: comps.filter(c => c.source === 'auto').length, keywords: out });
  }

  // ── 店舗診断（cantik独自の採点・読み取りのみ） ──
  // GET /api/admin?action=shindan&storeId=xxx       … 1店を採点
  // GET /api/admin?action=shindan&all=1             … 管理下の全店を採点（点の低い順＝穴の大きい順）
  // 採点の中身と根拠は api/_shindan.js。正本＝MEOシステム/ラクラクMEO_アルゴリズム.md。
  // Googleにも設定にも一切書き込まない。
  if (req.method === 'GET' && action === 'shindan') {
    const masterToken = await getMasterToken();
    if (!masterToken) return res.status(401).json({ error: 'GBP未連携' });
    const managed = await kvGet('managed_locations') || [];
    const tokenFor = async (m) => (m && m.storeId ? (await getAccessToken(m.storeId)) || masterToken : masterToken);

    if (req.query.all === '1') {
      // 全店。1店あたり数本のAPIを叩くので3店ずつ流す（GBP APIの流量制限に当てない）。
      const out = [];
      for (let i = 0; i < managed.length; i += 3) {
        const chunk = managed.slice(i, i + 3);
        const got = await Promise.all(chunk.map(async (m) => {
          const name = m.locId || m.locationName || '';
          try {
            const r = await shindanOne(name, await tokenFor(m), { withPerf: true });
            return r.error ? { title: m.title, locationName: name, error: r.error } : r;
          } catch (e) { return { title: m.title, locationName: name, error: e.message }; }
        }));
        out.push(...got);
      }
      const ok = out.filter((x) => !x.error).sort((a, b) => (a.score??101) - (b.score??101));
      const ng = out.filter((x) => x.error);
      // 全店に共通する穴＝半分以上の店で出ている指摘。ここが施策の優先順位になる。
      const tally = {};
      for (const r of ok) for (const it of r.items) tally[it.msg.replace(/（.*/, '')] = (tally[it.msg.replace(/（.*/, '')] || 0) + 1;
      const common = Object.entries(tally).filter(([, n]) => n >= Math.ceil(ok.length / 2))
        .sort((a, b) => b[1] - a[1]).map(([msg, n]) => ({ msg, stores: n }));
      return res.json({ at: new Date().toISOString(), stores: ok.length, failed: ng, common, results: ok });
    }

    const storeId = req.query.storeId || '';
    let m = managed.find((x) => String(x.locId || '').replace(/\//g, '_') === storeId || x.storeId === storeId);
    const name = req.query.locationName || (m && (m.locId || m.locationName)) || '';
    if (!name) return res.status(400).json({ error: 'storeId か locationName が必要' });
    const r = await shindanOne(name, await tokenFor(m), { withPerf: req.query.perf !== '0' });
    if (r.error) return res.status(502).json(r);
    return res.json({ at: new Date().toISOString(), ...r });
  }

  if (req.method === 'GET' && action === 'gbp-get') {
    const storeId = req.query.storeId;
    let locationName = req.query.locationName || '';
    let token = await getMasterToken();
    if (!locationName && storeId) {
      const managed = await kvGet('managed_locations') || [];
      const m = managed.find(x => String(x.locId || '').replace(/\//g, '_') === storeId || x.storeId === storeId);
      if (m) { locationName = m.locId || m.locationName || ''; if (m.storeId) token = (await getAccessToken(m.storeId)) || token; }
    }
    const locPart = String(locationName).match(/locations\/[^/]+/)?.[0];
    if (!locPart) return res.status(400).json({ error: 'locationName不明' });
    if (!token) return res.status(401).json({ error: 'GBP未連携' });
    try {
      // metadata/openInfo/serviceArea も取る。
      // ★重要: クチコミはリスティングが停止中・未公開でもAPIには残るため、「クチコミがある＝公開されている」ではない。
      //   公開されているかは metadata.hasVoiceOfMerchant（＝掲載資格あり）と openInfo.status で判定する。
      //   duplicateLocation が入っていれば重複として抑制されている。
      const r = await fetch(`https://mybusinessbusinessinformation.googleapis.com/v1/${locPart}?readMask=title,categories,phoneNumbers,websiteUri,profile,metadata,openInfo,serviceArea,storefrontAddress,labels,regularHours`, { headers: { Authorization: `Bearer ${token}` } });
      const d = await r.json();
      if (d.error) return res.status(502).json({ error: d.error.message || 'GBP取得失敗', code: d.error.code });
      const pc = d.categories?.primaryCategory;
      const ac = d.categories?.additionalCategories || [];
      // 営業時間を「MON 11:00-15:00,17:00-22:00」形式に整形（MEO投稿・素材まとめ用）
      const _DAYJ = { MONDAY: '月', TUESDAY: '火', WEDNESDAY: '水', THURSDAY: '木', FRIDAY: '金', SATURDAY: '土', SUNDAY: '日' };
      const _hm = (t) => t ? `${String(t.hours || 0).padStart(2, '0')}:${String(t.minutes || 0).padStart(2, '0')}` : '';
      const _hoursByDay = {};
      for (const p of (d.regularHours?.periods || [])) {
        const dj = _DAYJ[p.openDay] || p.openDay;
        (_hoursByDay[dj] = _hoursByDay[dj] || []).push(`${_hm(p.openTime)}-${_hm(p.closeTime)}`);
      }
      const hours = ['月', '火', '水', '木', '金', '土', '日'].map(dj => _hoursByDay[dj] ? `${dj} ${_hoursByDay[dj].join(',')}` : `${dj} 休`).join(' / ');
      const addressLines = (d.storefrontAddress?.addressLines || []).join(' ');
      const postalCode = d.storefrontAddress?.postalCode || '';
      // descriptionは本文も返す（登録済みの説明文を監査＝事実誤りや景表法NGの点検に必要。hasDescriptionだけでは中身を照合できない）
      return res.json({ title: d.title, websiteUri: d.websiteUri || '', phone: d.phoneNumbers?.primaryPhone || '', hasDescription: !!(d.profile && d.profile.description),
        description: (d.profile && d.profile.description) || '',
        primary: pc ? { id: pc.name, displayName: pc.displayName } : null,
        additional: ac.map(c => ({ id: c.name, displayName: c.displayName })),
        // 掲載状態の診断用
        published: !!(d.metadata && d.metadata.hasVoiceOfMerchant),   // false=公開されていない（未確認/停止/重複抑制）
        openStatus: (d.openInfo && d.openInfo.status) || '',           // OPEN / CLOSED_TEMPORARILY / CLOSED_PERMANENTLY
        duplicateOf: (d.metadata && d.metadata.duplicateLocation) || '',
        mapsUri: (d.metadata && d.metadata.mapsUri) || '',
        placeId: (d.metadata && d.metadata.placeId) || '',
        canOperateLocalPost: !!(d.metadata && d.metadata.canOperateLocalPost),
        // 住所を出しているか（サービス提供地域のみのビジネスは storefrontAddress が無い）
        hasStorefront: !!(d.storefrontAddress && (d.storefrontAddress.addressLines || []).length),
        serviceAreaPlaces: ((d.serviceArea && d.serviceArea.places && d.serviceArea.places.placeInfos) || []).length,
        // 一覧も返す（絞り込みには placeId が必要。既存のIDをそのまま再利用するのが安全）
        serviceAreaList: ((d.serviceArea && d.serviceArea.places && d.serviceArea.places.placeInfos) || []).map(p => ({ placeName: p.placeName, placeId: p.placeId })),
        hours, addressLines, postalCode,
        metadataRaw: d.metadata || null });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }

  // ── GBP店舗情報の更新（カテゴリ/説明/電話/URL）。社長承認の上で実行する対外アクション ──
  // body: { storeId?, locationName?, primaryCategoryId?, additionalCategoryIds?[], description?, phone?, websiteUri?, dryRun? }
  if (req.method === 'POST' && action === 'gbp-update') {
    const storeId = req.query.storeId || req.body.storeId;
    const b = req.body || {};
    let locationName = b.locationName || '';
    let token = await getMasterToken();
    if (!locationName && storeId) {
      const managed = await kvGet('managed_locations') || [];
      const m = managed.find(x => String(x.locId || '').replace(/\//g, '_') === storeId || x.storeId === storeId);
      if (m) { locationName = m.locId || m.locationName || ''; if (m.storeId) token = (await getAccessToken(m.storeId)) || token; }
    }
    const locPart = String(locationName).match(/locations\/[^/]+/)?.[0];
    if (!locPart) return res.status(400).json({ error: 'locationName不明（storeId か locationName を指定）' });
    if (!token) return res.status(401).json({ error: 'GBP未連携' });
    const bodyObj = {}; const masks = [];
    if (b.primaryCategoryId) {
      bodyObj.categories = { primaryCategory: { name: b.primaryCategoryId } };
      if (Array.isArray(b.additionalCategoryIds) && b.additionalCategoryIds.length) bodyObj.categories.additionalCategories = b.additionalCategoryIds.map(id => ({ name: id }));
      masks.push('categories');
    }
    if (typeof b.description === 'string') { bodyObj.profile = { description: b.description.slice(0, 750) }; masks.push('profile.description'); }
    if (typeof b.websiteUri === 'string') { bodyObj.websiteUri = b.websiteUri; masks.push('websiteUri'); }
    // サービス提供地域の更新。body.serviceAreaPlaces = [{placeId, placeName}, ...]
    // 広く取りすぎると1件あたりの関連性が薄まるため、主戦場に絞るのに使う。
    // ★placeIdは新規に作れないので、既存のserviceAreaから取得したIDをそのまま渡す（gbp-getのserviceAreaListが返す）。
    // マスクは phoneNumbers と同じ理由でオブジェクト単位 `serviceArea` を使う（サブフィールド指定は拒否される）。
    if (Array.isArray(b.serviceAreaPlaces)) {
      const infos = b.serviceAreaPlaces
        .filter(p => p && p.placeId)
        .slice(0, 20)
        .map(p => ({ placeName: String(p.placeName || ''), placeId: String(p.placeId) }));
      if (!infos.length) return res.status(400).json({ error: 'serviceAreaPlaces に placeId が必要です' });
      bodyObj.serviceArea = { businessType: 'CUSTOMER_AND_BUSINESS_LOCATION', places: { placeInfos: infos } };
      masks.push('serviceArea');
    }

    // 電話番号の更新。
    // ★注意: updateMaskに `phoneNumbers.primaryPhone` のようなサブフィールドを指定すると
    //   Googleが「Request contains an invalid argument」で必ず拒否する（同じ値の書き戻しでも失敗する）。
    //   マスクは `phoneNumbers` （オブジェクト単位）でなければならない。
    //   オブジェクト単位＝丸ごと置換なので、副番号(additionalPhones)を渡さない場合は
    //   現在の副番号を読み取って引き継ぐ（店の携帯を消さないため）。
    if (typeof b.phone === 'string') {
      let addl = Array.isArray(b.additionalPhones) ? b.additionalPhones.slice(0, 2).map(String) : null;
      if (!addl) {
        try {
          const cur = await fetch(`https://mybusinessbusinessinformation.googleapis.com/v1/${locPart}?readMask=phoneNumbers`, { headers: { Authorization: `Bearer ${token}` } });
          const cd = await cur.json();
          addl = (cd.phoneNumbers && cd.phoneNumbers.additionalPhones) || [];
        } catch (e) { addl = []; }
      }
      bodyObj.phoneNumbers = { primaryPhone: b.phone };
      if (addl.length) bodyObj.phoneNumbers.additionalPhones = addl;
      masks.push('phoneNumbers');
    }
    // サービス（自由記述サービス項目）: services=["メニュー名",...] ＋ カテゴリ(primaryCategoryId か serviceCategoryId)
    if (Array.isArray(b.services) && b.services.length) {
      const cat = b.primaryCategoryId || b.serviceCategoryId;
      if (!cat) return res.status(400).json({ error: 'services にはカテゴリ(primaryCategoryId か serviceCategoryId)が必要です' });
      bodyObj.serviceItems = b.services.slice(0, 100).map(s => ({ freeFormServiceItem: { category: cat, label: { displayName: String(s).slice(0, 120), languageCode: 'ja' } } }));
      masks.push('serviceItems');
    }
    // 営業時間: hours=[{day:'MON'..'SUN'|英名, open:'11:00', close:'22:00'},...]（同日内・複数可＝昼夜別に2件）
    if (Array.isArray(b.hours) && b.hours.length) {
      const DAY = { MON: 'MONDAY', TUE: 'TUESDAY', WED: 'WEDNESDAY', THU: 'THURSDAY', FRI: 'FRIDAY', SAT: 'SATURDAY', SUN: 'SUNDAY' };
      const T = (s) => { const m = String(s).match(/(\d{1,2}):(\d{2})/); return m ? { hours: +m[1], minutes: +m[2] } : null; };
      const periods = [];
      for (const h of (b.hours || [])) {
        const d = DAY[String(h.day || '').slice(0, 3).toUpperCase()] || String(h.day || '').toUpperCase();
        const o = T(h.open), c = T(h.close);
        if (Object.values(DAY).includes(d) && o && c) periods.push({ openDay: d, openTime: o, closeDay: d, closeTime: c });
      }
      if (periods.length) { bodyObj.regularHours = { periods }; masks.push('regularHours'); }
    }
    if (!masks.length) return res.status(400).json({ error: '更新項目がありません' });
    if (b.dryRun) return res.json({ dryRun: true, locPart, updateMask: masks.join(','), body: bodyObj });
    try {
      const r = await fetch(`https://mybusinessbusinessinformation.googleapis.com/v1/${locPart}?updateMask=${encodeURIComponent(masks.join(','))}`, {
        method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(bodyObj),
      });
      const d = await r.json();
      if (d.error) return res.status(502).json({ error: d.error.message || 'GBP更新失敗', code: d.error.code, details: d.error.details });
      return res.json({ success: true, updated: masks, title: d.title, primaryCategory: d.categories?.primaryCategory?.displayName, description: d.profile?.description });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }

  // ── GBP属性: カテゴリで利用可能な属性を一覧（id/表示名/型） ──
  if (req.method === 'GET' && action === 'gbp-attributes-list') {
    const token = await getMasterToken();
    if (!token) return res.status(401).json({ error: 'GBP未連携' });
    let categoryName = req.query.categoryName || '';
    if (!categoryName && req.query.storeId) {
      const l = ((await kvGet('managed_locations')) || []).find(x => String(x.locId || '').replace(/\//g, '_') === req.query.storeId);
      // カテゴリは _locations 側にあるためstoreIdからは取得できない場合がある。categoryName直指定を推奨。
    }
    if (!categoryName) return res.status(400).json({ error: 'categoryName必須（例: categories/gcid:cafe）' });
    try {
      const p = new URLSearchParams({ categoryName, regionCode: 'JP', languageCode: 'ja', showAll: 'false' });
      const r = await fetch(`https://mybusinessbusinessinformation.googleapis.com/v1/attributes?${p.toString()}`, { headers: { Authorization: `Bearer ${token}` } });
      const d = await r.json();
      if (d.error) return res.status(502).json({ error: d.error.message, code: d.error.code });
      const list = (d.attributeMetadata || []).filter(a => !a.deprecated).map(a => ({ id: a.parent, name: a.displayName, type: a.valueType, group: a.groupDisplayName || '' }));
      return res.json({ attributes: list });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }

  // ── GBP属性の設定（BOOL属性を中心に。body.attributes=[{id:"attributes/xxx", bool:true}] or {id, enums:[...]}） ──
  if (req.method === 'POST' && action === 'gbp-attributes-set') {
    const storeId = req.query.storeId || req.body.storeId;
    const b = req.body || {};
    let locationName = b.locationName || '';
    let token = await getMasterToken();
    if (!locationName && storeId) {
      const m = ((await kvGet('managed_locations')) || []).find(x => String(x.locId || '').replace(/\//g, '_') === storeId || x.storeId === storeId);
      if (m) { locationName = m.locId || m.locationName || ''; if (m.storeId) token = (await getAccessToken(m.storeId)) || token; }
    }
    const locPart = String(locationName).match(/locations\/[^/]+/)?.[0];
    if (!locPart) return res.status(400).json({ error: 'locationName不明' });
    if (!token) return res.status(401).json({ error: 'GBP未連携' });
    const attrs = (b.attributes || []).map(a => {
      const o = { name: a.id };
      if (Array.isArray(a.enums)) o.repeatedEnumValue = { setValues: a.enums };
      // URL型の属性（url_appointment / url_reservations / url_instagram など）。
      // プロフィール本体に予約ボタンやSNSリンクを出すのに使う（投稿のCTAとは別物）。
      else if (typeof a.url === 'string' && a.url) o.uriValues = [{ uri: a.url }];
      else o.values = [a.bool !== false];
      return o;
    });
    if (!attrs.length) return res.status(400).json({ error: 'attributes必須' });
    if (b.dryRun) return res.json({ dryRun: true, locPart, body: { name: `${locPart}/attributes`, attributes: attrs } });
    try {
      const mask = attrs.map(a => a.name).join(',');
      const r = await fetch(`https://mybusinessbusinessinformation.googleapis.com/v1/${locPart}/attributes?attributeMask=${encodeURIComponent(mask)}`, {
        method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: `${locPart}/attributes`, attributes: attrs }),
      });
      const d = await r.json();
      if (d.error) return res.status(502).json({ error: d.error.message, code: d.error.code });
      return res.json({ success: true, count: (d.attributes || []).length });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }

  return res.status(405).end();
}
