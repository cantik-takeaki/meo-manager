// admin.js から呼ぶ投稿の確認の入口。認証は admin.js 側で済ませてから呼ぶ。
//   post-confirm-queue      POST 機械用（CRON_SECRET）  登録して店へ確認を送る
//   post-confirm-inventory  GET  機械用                 週ごと・店ごとの状態
//   cron-post-autopublish   GET  機械用（毎日1回）       通知から72時間たった承認待ちを公開。inspect=1 で送らずに対象を読む
//   post-approve / post-edit POST LINEの受け口（合言葉）  ボタンと「直してほしい」の次の発言
//   post-confirmation-email GET/POST 署名つきリンク      メールの確認ページ
import { kvGet, kvSet, kvGetMany, kvCompareSet, kvScanKeys } from '../api/_kv.js';
import { getAccessToken, getMasterToken } from '../api/_tokens.js';
import { queuePost, postAction, autoPublishPosts, postInventory, unavailableStore, POST_ENABLED_KEY } from './post-confirmation.js';
import { sendPostLine, sendPostEmail, postConfirmationPage } from './post-confirmation-view.js';
import { publishLocalPost, verifyLocalPost } from './gbp-local-post.js';

export const POST_ACTIONS = ['post-confirm-queue', 'post-confirm-inventory', 'cron-post-autopublish', 'post-approve', 'post-edit', 'post-confirmation-email'];

async function lineToken() { return (await kvGet('line_conn__review_alert'))?.token || ''; }

async function pushText(to, text) {
  const token = await lineToken();
  if (!token || !to) return;
  await fetch('https://api.line.me/v2/bot/message/push', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ to, messages: [{ type: 'text', text: text.slice(0, 4900) }] }), signal: AbortSignal.timeout(10000) });
}

async function common() {
  const paused = await kvGet('meo_paused_stores') || [];
  const managed = await kvGet('managed_locations') || [];
  const central = await kvGet('review_alert_line') || {};
  const token = async m => (m.storeId && await getAccessToken(m.storeId)) || await getMasterToken();
  return {
    verify: p => verifyLocalPost(p, { managed, token }),
    get: kvGet, set: kvSet, getMany: kvGetMany, cas: kvCompareSet, paused, managed, central,
    routes: await kvGet('review_confirmation_routes'),
    publish: p => publishLocalPost(p, { managed, unavailable: id => unavailableStore(id, paused),
      token,
      log: async e => { const l = await kvGet('post_publish_log') || []; await kvSet('post_publish_log', [e, ...l].slice(0, 300)); } }),
    // 店が「直してほしい」で書いた文は、社内の確認グループへ知らせる（自動では直さない・出さない）
    notifyStaff: (p, text) => pushText(central.group, `【投稿の直しの依頼】${p.store}（週 ${p.week}・番号 ${p.id}）\n${text}\n\n直したら、同じ週の登録をし直すと店へ送り直します。`),
  };
}

export async function handlePostConfirmation(action, req, res) {
  if (action === 'post-confirmation-email') return postConfirmationPage(req, res, await common());
  if (action === 'post-confirm-inventory') {
    if (req.method !== 'GET') return res.status(405).end();
    res.setHeader('Cache-Control', 'private, no-store');
    return res.json({ enabled: await kvGet(POST_ENABLED_KEY) === true, ...await postInventory({ week: req.query.week ? String(req.query.week) : '' }, { get: kvGet, getMany: kvGetMany }) });
  }
  if (action === 'cron-post-autopublish') {
    if (req.method !== 'GET') return res.status(405).end();
    const d = await common();
    const out = await autoPublishPosts({ ...d, scanKeys: kvScanKeys, max: req.query.force === '1' ? 40 : 20, dryRun: req.query.inspect === '1', force: req.query.force === '1' });
    if (req.query.inspect !== '1' && !out.skipped) await kvSet('cron_post_autopublish_last', { at: new Date().toISOString(), ...out });
    return res.json(out);
  }
  if (action === 'post-confirm-queue') {
    if (req.method !== 'POST') return res.status(405).end();
    const d = await common(), token = await lineToken();
    try {
      return res.json(await queuePost(req.body || {}, { ...d,
        line: token ? x => sendPostLine(x, { token, includedLimit: Number(process.env.REVIEW_LINE_INCLUDED_LIMIT || 5000) }) : null,
        email: x => sendPostEmail(x, { get: kvGet }) }));
    } catch (e) { return res.status(400).json({ error: e.message }); }
  }
  if (action === 'post-approve' || action === 'post-edit') {
    if (req.method !== 'POST') return res.status(405).end();
    const b = req.body || {}, d = await common();
    return res.json(await postAction({ action: action === 'post-edit' ? 'text' : 'decision', sourceType: b.sourceType, groupId: b.groupId, userId: b.userId,
      text: b.text, id: b.id, revision: b.revision, decision: b.decision }, d));
  }
  return null;
}
