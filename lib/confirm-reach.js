// 店ごとの確認通知が届く状態かを、何も送らずに確かめる（2026-12-15 社長「それぞれの店舗のグループラインとメールにそれぞれ送れるか確認【実際には送るな】」）。
// LINE＝グループの情報と人数を読むだけ（ボットがグループに居なければ読めない）。メール＝宛先のドメインに受信の設定（MX）があるかだけ。
import dns from 'node:dns/promises';
import { isConfirmExempt } from './confirm-exempt.js';

const mask = s => String(s || '').replace(/^(.{3}).*(@.*)$/, '$1…$2').replace(/^(C.{6}).+$/, '$1…');

export async function confirmReach({ kvGet, fetchImpl = fetch, resolveMx = dns.resolveMx }) {
  const cfg = await kvGet('review_confirmation_routes') || {};
  const managed = await kvGet('managed_locations') || [];
  const paused = await kvGet('meo_paused_stores') || [];
  const mail = await kvGet('review_confirmation_mail_transport') || {};
  const token = (await kvGet('line_conn__review_alert'))?.token || '';
  const stores = [];
  for (const m of managed) {
    const id = String(m.locationName || m.locId || '').match(/(\d+)$/)?.[1];
    if (!id || stores.some(s => s.storeId === id)) continue;
    const stop = paused.some(p => String(p.lid || p) === id);
    const routes = (cfg.routes || []).filter(r => r.storeId === id);
    const out = [];
    for (const r of routes) {
      const row = { channel: r.channel, to: mask(r.to), verified: !!r.verified, ok: false, detail: '' };
      if (r.channel === 'line') {
        if (!token) row.detail = 'LINEの鍵が無い';
        else {
          try {
            const g = await fetchImpl('https://api.line.me/v2/bot/group/' + encodeURIComponent(r.to) + '/summary', { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(8000) });
            if (g.ok) {
              const j = await g.json();
              const c = await fetchImpl('https://api.line.me/v2/bot/group/' + encodeURIComponent(r.to) + '/members/count', { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(8000) });
              const n = c.ok ? (await c.json()).count : null;
              row.ok = true; row.detail = 'グループ「' + (j.groupName || '') + '」' + (n != null ? n + '人' : '');
            } else row.detail = g.status === 404 ? 'ボットがグループに居ない（' + g.status + '）' : 'LINEの読み取りに失敗（' + g.status + '）';
          } catch (e) { row.detail = 'LINEに届かない（' + String(e.message || e).slice(0, 60) + '）'; }
        }
      } else if (r.channel === 'email') {
        const dom = String(r.to).split('@')[1] || '';
        try {
          const mx = await resolveMx(dom);
          row.ok = mx.length > 0 && mail.enabled === true;
          row.detail = (mx.length ? '受信の設定あり（' + dom + '）' : '受信の設定が無い（' + dom + '）') + (mail.enabled === true ? '' : '・メールの送信が無効');
        } catch (e) { row.detail = '宛先のドメインが引けない（' + dom + '）'; }
      }
      if (!r.verified) { row.ok = false; row.detail += '・照合済みでない'; }
      out.push(row);
    }
    stores.push({ storeId: id, store: m.title || '', paused: stop, exempt: isConfirmExempt(id), routes: out,
      result: stop ? '運用停止中' : out.some(x => x.ok) ? (out.every(x => x.ok) ? '届く' : '一部届かない') : (isConfirmExempt(id) ? '確認不要の店（送らない）' : '届け先が無い・届かない') });
  }
  return { enabled: cfg.enabled === true, mailEnabled: mail.enabled === true, stores };
}
