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
import { isConfirmExempt } from './confirm-exempt.js';

// 2026-12-10 社長「内容が重複してたりきもい」：古い型の締めの2行目（お礼の二重）を外してから公開する。
export function cleanOldReply(text) {
  return String(text || '').replace(/\r\n/g, '\n').split('\n').filter(l => !/^この度は(?:誠に)?ありがとうございました。$/u.test(l.trim())).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
const OWN = /東海林\s*武朗|金指\s*昂飛/u;

export const AUTO_PUBLISH_HOURS = 72;

// 2026-12-17 契約終了の店（api/_review_line.js の unavailableCard と同じ番号＋羊大厨）。ボタンの承認だけで止めていて、自動公開では止めていなかった
const ENDED_LIDS = ['12710891692154182344', '14984985453847878910'];
const lidOf = p => String(p.sid || p.locationName || p.locId || '').match(/(\d+)$/)?.[1] || '';

export function autoPublishable(p, { now, alerted, latestId, force = false, paused = [] }) {
  if (!p || p.status !== 'pending' || p.controlTest) return '承認待ちではない';
  if (ENDED_LIDS.includes(lidOf(p)) || paused.some(v => String(v.lid) === lidOf(p))) return '契約終了か運用停止中の店';
  if (!p.reviewId || !p.locationName || !String(p.reply || '').trim()) return '公開に必要な情報が無い';
  // 2026-12-17 社長「一旦現状で口コミの返信できていないのと投稿できていないのは投稿してしまって 先方に連絡はしないでいい」。
  // force（管理用の入口から1回だけ）は、店への通知と3日の待ちを飛ばす。禅・文の崩れ・当社の人の口コミは force でも止める。
  if (!force) {
    if (!alerted.has(p.reviewId) && !isConfirmExempt(p.locationName)) return '店への通知が届いた記録が無い';
    const created = Math.max(Date.parse(p.createdAt || ''), Date.parse(p.clockAt || '') || 0); // 直した・送り直した時から数え直す
    if (!Number.isFinite(created) || now - created < AUTO_PUBLISH_HOURS * 3600 * 1000) return '3日たっていない';
  }
  // 2026-12-16 社長「全て同じ条件で3日返ってこなかったら公開にして」。星や苦情の判定では止めない。
  // 禅は「まだ返さない」の決まり（2026-12）なので、確認不要の店でも口コミは出さない。
  if (String(p.locationName).endsWith('/3635533343268879986')) return '禅はまだ返さない';
  if (latestId && latestId !== p.id) return '最新の返信案ではない';
  // 2026-12-10 返信案の文の検査。お礼の二重は外して出すが、外しても残る崩れは人が直す。
  const r = cleanOldReply(p.reply);
  if ((r.match(/ありがとう/g) || []).length > 1) return '返信案にお礼が2回ある';
  if (/安心(?:いた)?しました|今後とも何卒よろしくお願いいたしますで/u.test(r) || r.split('\n').some(l => /^[。、\s]+$/u.test(l))) return '返信案の文が崩れている';
  if (OWN.test(String(p.name || p.reviewer || ''))) return '当社の人の口コミ';
  return '';
}

// 2026-12-22 店か当社が承認したのに、Googleを読めず送れなかった返信。まだ何も送っていないので送り直してよい。
export const MAX_READ_RETRY = 40;
export function approvedUnsent(p) {
  return !!p && !String(p.locationName || '').endsWith('/3635533343268879986') /* 禅はまだ返さない */ && p.status === 'failed' && !p.controlTest && !!p.by && !!String(p.reply || '').trim()
    && (!!p.readFail || /口コミを取得できない/.test(String(p.resultText || p.result || ''))) && (p.readRetries || 0) < MAX_READ_RETRY;
}

export async function autoPublishStale({ kvScanKeys, kvGet, kvSet, publish, prefix, now = Date.now(), max = 10, dryRun = false, force = false, retryOnly = false, notify = null }) {
  const out = { checked: 0, retried: [], stuck: [], published: [], held: [], failed: [], due: [] };
  const alerted = new Set((await kvGet('review_line_alerted')) || []);
  const paused = (await kvGet('meo_paused_stores')) || [];
  const keys = await kvScanKeys(prefix + '*');
  for (const key of keys) {
    if (out.published.length + out.failed.length >= max) break;
    const p = await kvGet(key);
    if (approvedUnsent(p) && !ENDED_LIDS.includes(lidOf(p)) && !paused.some(v => String(v.lid) === lidOf(p))) {
      out.stuck.push([p.store, p.at || '', p.readFail || p.resultText || '', p.readRetries || 0]);
      if (dryRun) continue;
      const again = await kvGet(key);
      if (!approvedUnsent(again)) continue;
      await kvSet(key, { ...again, status: 'sending', retryAt: new Date(now).toISOString() });
      let r;
      try { r = await publish(again); } catch (e) { r = { status: 'needs_check', text: String(e.message || e) }; }
      await kvSet(key, { ...again, status: r.status, resultText: r.text, readFail: r.readFail || '', readRetries: (again.readRetries || 0) + 1, doneAt: new Date().toISOString() });
      out.retried.push([p.store, r.status, r.readFail || '']);
      // 2回続けて読めない・送れたか分からないときは、社内の公式LINEへ1度だけ知らせる（店へは送らない）
      if (notify && (r.status === 'needs_check' || (r.status === 'failed' && (again.readRetries || 0) === 1))) {
        try { await notify(`口コミの返信がGoogleに出ていません。\n${p.store}\n店は承認済みです。\n理由：${r.readFail || r.text || ''}`, 'review-retry-' + p.id + '-' + r.status); } catch { /* 知らせの失敗で止めない */ }
      }
      if (out.retried.length >= 2) break; // 60秒の上限に収める
      continue;
    }
    if (retryOnly) continue;
    if (!p || p.status !== 'pending') continue;
    out.checked++;
    const why = autoPublishable(p, { now, alerted, force, paused, latestId: p.reviewId ? await kvGet('rv_latest_' + p.reviewId) : null });
    if (why) { if (why !== '3日たっていない') out.held.push([p.store, why]); continue; }
    if (dryRun) { out.due.push([p.store, p.star, p.createdAt]); continue; }
    const at = new Date(now).toISOString();
    // 押した瞬間に記録する（人の承認と同時でも二重に送らない）
    const again = await kvGet(key);
    if (!again || again.status !== 'pending') continue;
    await kvSet(key, { ...p, status: 'sending', by: force ? 'force-20261217' : 'auto-3days', at });
    let r;
    try { r = await publish({ ...p, reply: cleanOldReply(p.reply) }); } catch (e) { r = { status: 'needs_check', text: String(e.message || e) }; }
    await kvSet(key, { ...p, status: r.status, by: force ? 'force-20261217' : 'auto-3days', at, doneAt: new Date().toISOString(), result: r.text });
    (r.status === 'sent' ? out.published : out.failed).push([p.store, r.status]);
  }
  return out;
}
