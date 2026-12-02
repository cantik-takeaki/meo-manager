// 店へ返信案を知らせてから3日（72時間）返事が無い口コミの返信を、Googleへ公開する。
// 社長指示 2026-12-03「口コミも3日間連絡なかったら投稿するようにして」（承認例外⑦）。
// 公開するのは次をすべて満たすものだけ。1つでも外れたら承認待ちのまま残す。
//   ・状態が承認待ち（pending）で、操作の試験カードではない
//   ・店への通知が届いた記録がある（review_line_alerted に口コミIDがある）
//   ・作られてから72時間以上たっている
//   ・星4以上で、苦情・要望・皮肉の判定に当たらない（低評価と苦情は人が返す）
//   ・同じ口コミの最新の返信案である
// 公開の中身の検査と、Google上で返信済みか・口コミが変わっていないかの確認は publishConfirmedReview が行う。
import { classifyReview } from '../api/_review_safety.js';

export const AUTO_PUBLISH_HOURS = 72;

export function autoPublishable(p, { now, alerted, latestId }) {
  if (!p || p.status !== 'pending' || p.controlTest) return '承認待ちではない';
  if (!p.reviewId || !p.locationName || !String(p.reply || '').trim()) return '公開に必要な情報が無い';
  if (!alerted.has(p.reviewId)) return '店への通知が届いた記録が無い';
  const created = Date.parse(p.createdAt || '');
  if (!Number.isFinite(created) || now - created < AUTO_PUBLISH_HOURS * 3600 * 1000) return '3日たっていない';
  const star = Number(p.star) || 0;
  if (star < 4) return '星3以下は人が返す';
  const c = classifyReview(p.review || '', star);
  if (c.needsHuman || c.complaint) return '苦情・要望の判定に当たる';
  if (latestId && latestId !== p.id) return '最新の返信案ではない';
  return '';
}

export async function autoPublishStale({ kvScanKeys, kvGet, kvSet, publish, prefix, now = Date.now(), max = 10, dryRun = false }) {
  const out = { checked: 0, published: [], held: [], failed: [], due: [] };
  const alerted = new Set((await kvGet('review_line_alerted')) || []);
  const keys = await kvScanKeys(prefix + '*');
  for (const key of keys) {
    if (out.published.length + out.failed.length >= max) break;
    const p = await kvGet(key);
    if (!p || p.status !== 'pending') continue;
    out.checked++;
    const why = autoPublishable(p, { now, alerted, latestId: p.reviewId ? await kvGet('rv_latest_' + p.reviewId) : null });
    if (why) { if (why !== '3日たっていない') out.held.push([p.store, why]); continue; }
    if (dryRun) { out.due.push([p.store, p.star, p.createdAt]); continue; }
    const at = new Date(now).toISOString();
    // 押した瞬間に記録する（人の承認と同時でも二重に送らない）
    const again = await kvGet(key);
    if (!again || again.status !== 'pending') continue;
    await kvSet(key, { ...p, status: 'sending', by: 'auto-3days', at });
    let r;
    try { r = await publish(p); } catch (e) { r = { status: 'needs_check', text: String(e.message || e) }; }
    await kvSet(key, { ...p, status: r.status, by: 'auto-3days', at, doneAt: new Date().toISOString(), result: r.text });
    (r.status === 'sent' ? out.published : out.failed).push([p.store, r.status]);
  }
  return out;
}
