// 公式LINEに店から届いた発言を、すべて記録として残す（社長指示 2026-12-16「公式ラインで返ってきた内容は全て記録として蓄積して」）。
// 直しの依頼（fixRequests）はカードを送り直すと消えるため、届いた時点の発言を日ごとに別のキーへ足していく。
// 記録は社内だけで使う。店や外部には出さない。
export const LOG_PREFIX = 'store_line_log_';
export const LOG_DAYS_KEY = 'store_line_log_days';
const PER_DAY = 2000;

const jstDay = iso => {
  const d = new Date(Date.parse(iso) + 9 * 3600000);
  return d.toISOString().slice(0, 10).replace(/-/g, '');
};

/** LINEのイベントから、記録する1行を作る。店の発言（文字・画像など）と、ボタンの操作だけを残す。 */
export function toEntry(e, now) {
  const s = e.source || {};
  const at = e.timestamp ? new Date(e.timestamp).toISOString() : now;
  const base = { at, sourceType: s.type || '', groupId: s.groupId || s.roomId || '', userId: s.userId || '', webhookEventId: e.webhookEventId || '' };
  if (e.type === 'message') {
    const m = e.message || {};
    return { ...base, kind: 'message', messageType: m.type || '', messageId: m.id || '', text: m.type === 'text' ? String(m.text || '').slice(0, 5000) : '' };
  }
  if (e.type === 'postback') return { ...base, kind: 'postback', data: String((e.postback && e.postback.data) || '').slice(0, 500) };
  return null;
}

/** deps = { get, set, now } */
export async function logStoreEvents(events, deps) {
  const now = (deps.now || (() => new Date().toISOString()))();
  const rows = (events || []).map(e => toEntry(e, now)).filter(Boolean);
  if (!rows.length) return 0;
  const byDay = {};
  for (const r of rows) (byDay[jstDay(r.at)] ||= []).push(r);
  for (const [day, add] of Object.entries(byDay)) {
    const key = LOG_PREFIX + day, cur = (await deps.get(key)) || [];
    const seen = new Set(cur.map(x => x.webhookEventId).filter(Boolean));
    const fresh = add.filter(x => !x.webhookEventId || !seen.has(x.webhookEventId));
    if (fresh.length) await deps.set(key, [...cur, ...fresh].slice(-PER_DAY));
    const days = (await deps.get(LOG_DAYS_KEY)) || [];
    if (!days.includes(day)) await deps.set(LOG_DAYS_KEY, [...days, day].slice(-400));
  }
  return rows.length;
}

/** 社内の読み取り用。since（YYYYMMDD）以降の日の記録と、グループと店の対応を返す。 */
export async function readStoreLog(since, deps) {
  const days = ((await deps.get(LOG_DAYS_KEY)) || []).filter(d => !since || d >= since);
  const out = {};
  for (const d of days) out[d] = (await deps.get(LOG_PREFIX + d)) || [];
  const routes = ((await deps.get('review_confirmation_routes')) || {}).routes || [];
  const groups = routes.filter(r => r.channel === 'line').map(r => ({ storeId: r.storeId, groupId: r.to }));
  return { days: out, groups };
}
