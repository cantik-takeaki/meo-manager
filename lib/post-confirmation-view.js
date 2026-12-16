// 投稿の確認の見た目と送り方（LINEの画像つきカード・メール・メールの確認ページ）。口コミの確認と同じ作り。
import crypto from 'node:crypto';
import { postRevision, postAction, POST_PREFIX, POST_NOTICE, CTA_LABEL, STATUS_LABEL } from './post-confirmation.js';

const clip = (s, n) => { const t = String(s || '').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const isArticle = p => p.kind === 'article';
export const headLine = p => isArticle(p) ? 'ホームページの記事の確認をお願いします' : p.article ? 'Googleの投稿とホームページの記事の確認をお願いします' : 'Googleの投稿の確認をお願いします';
export const ctaText = p => p.callToActionType === 'CALL' ? '電話（Googleの店の電話番号）' : `${CTA_LABEL[p.callToActionType] || p.callToActionType}（${p.callToActionUrl}）`;

/** LINEのカード（Flex bubble）。画像・本文・ボタンの行き先・3日の案内・3つのボタン。 */
export function postBubble(p) {
  const rev = postRevision(p);
  if (isArticle(p)) return articleBubble(p, rev);
  const t = (text, extra = {}) => ({ type: 'text', text, wrap: true, size: 'sm', color: '#1e293b', ...extra });
  const pb = (label, d, style) => ({ type: 'button', height: 'sm', style, ...(style === 'primary' ? { color: '#0f4aa2' } : {}),
    action: { type: 'postback', label, data: `pc=${d}&id=${p.id}&rev=${rev}`, displayText: `${label}：${clip(p.store, 20)}` } });
  return {
    type: 'bubble', size: 'mega',
    header: { type: 'box', layout: 'vertical', backgroundColor: '#0f4aa2', paddingAll: '12px', contents: [
      { type: 'text', text: p.test ? '投稿の確認（社内の試験・Googleへの投稿なし）' : headLine(p), color: '#ffffff', size: 'xs', wrap: true },
      { type: 'text', text: clip(p.store, 60), color: '#ffffff', weight: 'bold', size: 'md', wrap: true },
    ] },
    hero: { type: 'image', url: p.mediaUrl, size: 'full', aspectRatio: '4:3', aspectMode: 'fit', backgroundColor: '#f1f5f9' },
    body: { type: 'box', layout: 'vertical', spacing: 'md', contents: [
      { type: 'text', text: '投稿する文（まだ投稿していません）', weight: 'bold', size: 'sm', color: '#0a2e5c' },
      ...p.summary.split(/\n\s*\n/).map(part => t(part)),
      { type: 'separator' },
      t('投稿のボタン：' + ctaText(p), { size: 'xs', color: '#475569' }),
      ...(p.article ? [
        { type: 'separator' },
        { type: 'text', text: 'ホームページの記事は右のカードにあります（横にめくってください）', weight: 'bold', size: 'sm', color: '#0a2e5c', wrap: true },
        t('「この内容で公開する」で、Googleの投稿と記事の両方を公開します。', { size: 'xs', color: '#475569' }),
      ] : []),
      t(POST_NOTICE, { size: 'sm', color: '#b91c1c', weight: 'bold' }),
      t(`番号 ${p.id}`, { color: '#94a3b8', size: 'xxs' }),
    ] },
    footer: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [
      pb('この内容で公開する', 'ok', 'primary'), pb('直してほしい', 'fix', 'secondary'), pb('今回は出さない', 'ng', 'secondary'),
    ] },
  };
}

/** LINEで送る中身。記事つきの投稿は、1枚目に投稿・2枚目に記事の表紙を並べた横にめくるカードにする（社長 2026-12-16「SEOの方は今後確認で記事のサムネイルを出したい」）。 */
export function postContents(p) {
  if (isArticle(p) || !p.article) return postBubble(p);
  return { type: 'carousel', contents: [postBubble(p), articleBubble(p, postRevision(p))] };
}

/** 記事だけのカード（2026-12-04）。表紙・題・全文へのリンク・3日の案内・3つのボタン。Googleには何も出さない。 */
function articleBubble(p, rev) {
  const t = (text, extra = {}) => ({ type: 'text', text, wrap: true, size: 'sm', color: '#1e293b', ...extra });
  const pb = (label, d, style) => ({ type: 'button', height: 'sm', style, ...(style === 'primary' ? { color: '#0f4aa2' } : {}),
    action: { type: 'postback', label, data: `pc=${d}&id=${p.id}&rev=${rev}`, displayText: `${label}：${clip(p.store, 20)}` } });
  return {
    type: 'bubble', size: 'mega',
    header: { type: 'box', layout: 'vertical', backgroundColor: '#0f4aa2', paddingAll: '12px', contents: [
      { type: 'text', text: p.test ? '記事の確認（社内の試験・公開なし）' : isArticle(p) ? headLine(p) : 'ホームページの記事の確認（2枚目）', color: '#ffffff', size: 'xs', wrap: true },
      { type: 'text', text: clip(p.store, 60), color: '#ffffff', weight: 'bold', size: 'md', wrap: true },
    ] },
    ...(p.article.coverUrl ? { hero: { type: 'image', url: p.article.coverUrl, size: 'full', aspectRatio: '3:2', aspectMode: 'fit', backgroundColor: '#f1f5f9' } } : {}),
    body: { type: 'box', layout: 'vertical', spacing: 'md', contents: [
      { type: 'text', text: 'ホームページの記事（まだ公開していません）', weight: 'bold', size: 'sm', color: '#0a2e5c' },
      t(p.article.title, { weight: 'bold' }),
      { type: 'button', height: 'sm', style: 'link', action: { type: 'uri', label: '記事の全文を見る', uri: p.article.url } },
      t(isArticle(p) ? 'Googleの投稿はありません。この記事だけのご確認です。' : '「この内容で公開する」で、1枚目のGoogleの投稿と、この記事の両方を公開します。', { size: 'xs', color: '#475569' }),
      t(POST_NOTICE, { size: 'sm', color: '#b91c1c', weight: 'bold' }),
      t(`番号 ${p.id}`, { color: '#94a3b8', size: 'xxs' }),
    ] },
    footer: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [
      pb('この内容で公開する', 'ok', 'primary'), pb('直してほしい', 'fix', 'secondary'), pb('今回は出さない', 'ng', 'secondary'),
    ] },
  };
}

/** 公式LINEで店のグループへ送る。無料枠の残りが足りないときは送らずに保留する（口コミの確認と同じ判定）。 */
export async function sendPostLine({ record, to, retryKey }, { token, request = fetch, includedLimit = 5000 }) {
  const get = async path => { const r = await request('https://api.line.me/v2/bot/' + path, { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(7000) }); if (!r.ok) throw new Error('LINE情報を取得できません。'); return r.json(); };
  const [quota, usage, members] = await Promise.all([get('message/quota'), get('message/quota/consumption'), get('group/' + to + '/members/count')]);
  if (![200, 5000].includes(includedLimit) || quota.type !== 'limited' || quota.value !== includedLimit || !Number.isInteger(usage.totalUsage) || !Number.isInteger(members.count) || members.count < 1 || usage.totalUsage + members.count > includedLimit)
    return { accepted: false, notSent: true, reason: 'LINEの契約枠と通知上限が一致しないか残数が足りないため保留しました。' };
  const r = await request('https://api.line.me/v2/bot/message/push', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'X-Line-Retry-Key': retryKey },
    body: JSON.stringify({ to, messages: [{ type: 'flex', altText: ((isArticle(record) ? 'ホームページの記事の確認：' : record.article ? 'Googleの投稿と記事の確認：' : 'Googleの投稿の確認：') + record.store).slice(0, 390), contents: postContents(record) }] }), signal: AbortSignal.timeout(10000) });
  return { accepted: r.ok || (r.status === 409 && !!r.headers.get('x-line-accepted-request-id')), reason: r.ok ? '' : 'LINE HTTP ' + r.status };
}

// メールの確認ページの合言葉。口コミの確認ページの合言葉とは混ざらないよう、署名の前に 'post:' を付ける。
const sign = (payload, secret) => crypto.createHmac('sha256', secret).update('post:' + payload).digest('base64url');
export function signPostAccess(p, to, secret, now = Date.now()) {
  if (!secret) throw new Error('確認リンクの合言葉が未設定です。');
  const payload = Buffer.from(JSON.stringify({ k: 'post', id: p.id, revision: postRevision(p), storeId: p.storeId, to, exp: now + 7 * 86400000 })).toString('base64url');
  return payload + '.' + sign(payload, secret);
}
export function verifyPostAccess(token, secret, now = Date.now()) {
  if (typeof token !== 'string' || token.length > 2000 || !secret) return null;
  const [payload, sig, ...extra] = token.split('.'); if (extra.length || !sig) return null;
  const expected = sign(payload, secret);
  if (expected.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig))) return null;
  try { const v = JSON.parse(Buffer.from(payload, 'base64url')); return v.k === 'post' && /^[0-9a-f]{10}$/.test(v.id) && /^[0-9a-f]{16}$/.test(v.revision) && v.exp > now ? v : null; } catch { return null; }
}
export const postPageUrl = access => 'https://meo.cantik.co.jp/api/admin?action=post-confirmation-email&access=' + encodeURIComponent(access);

export function postEmail(p, url) {
  if (isArticle(p)) {
    return { subject: `【ホームページの記事の確認】${p.store}／番号 ${p.id}`, text: ['お世話になっております。\nホームページに載せる記事をご確認ください。\nまだ公開しておりません。\nGoogleの投稿はありません。',
      `店舗：${p.store}\n確認番号：${p.id}`, '【ホームページの記事】\n' + p.article.title + '\n' + p.article.url,
      '【確認ページ（公開・直す・出さない）】\n' + url + '\nリンクを開くだけでは公開されません。\nこの確認リンクは7日間有効です。', POST_NOTICE, '株式会社cantik\ninfo@cantik.co.jp'].join('\n\n') };
  }
  const subject = `【${p.article ? 'Googleの投稿と記事の確認' : 'Googleの投稿の確認'}】${p.store}／番号 ${p.id}`;
  const text = [p.article ? 'お世話になっております。\n今週のGoogleの投稿とホームページの記事をご確認ください。\nどちらもまだ公開しておりません。' : 'お世話になっております。\n今週のGoogleの投稿の画像と文をご確認ください。\nGoogleにはまだ投稿しておりません。',
    `店舗：${p.store}\n確認番号：${p.id}`, '【投稿する文】\n' + p.summary, '【投稿のボタン】\n' + ctaText(p), '【画像】\n' + p.mediaUrl,
    ...(p.article ? ['【ホームページの記事】\n' + p.article.title + '\n' + p.article.url] : []),
    '【確認ページ（公開・直す・出さない）】\n' + url + '\nリンクを開くだけではGoogleに投稿されません。\nこの確認リンクは7日間有効です。', POST_NOTICE, '株式会社cantik\ninfo@cantik.co.jp'].join('\n\n');
  return { subject, text };
}

/** メールで送る（口コミの確認と同じ送信口 cantik.co.jp/line/review-mail.php・info@cantik.co.jp 名義）。 */
export async function sendPostEmail({ record, to, retryKey }, { get, request = fetch }) {
  const transport = await get('review_confirmation_mail_transport');
  if (transport?.enabled !== true || transport?.from !== 'info@cantik.co.jp') return { accepted: false, notSent: true, reason: 'メール送信の接続確認待ちです。' };
  const secret = await get('review_approve_secret');
  const mail = postEmail(record, postPageUrl(signPostAccess(record, to, secret)));
  const r = await request('https://cantik.co.jp/line/review-mail.php', { method: 'POST', headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'info@cantik.co.jp', to, subject: mail.subject, text: mail.text, key: retryKey }), signal: AbortSignal.timeout(10000) });
  if (!r.ok) return { accepted: false, reason: 'メール送信結果を照合する必要があります。' };
  return { accepted: (await r.json()).accepted === true };
}

/** メールの確認ページ。開くだけでは何も起きない。操作は画面のボタンから（同じサイトからの送信だけ受ける）。 */
export async function postConfirmationPage(req, res, deps) {
  res.setHeader('Cache-Control', 'private, no-store'); res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src https:; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  if (!['GET', 'POST'].includes(req.method)) return res.status(405).end();
  const v = verifyPostAccess(req.query.access, await deps.get('review_approve_secret'));
  const route = v && (deps.routes?.routes || []).find(r => r.storeId === v.storeId && r.to === v.to && r.channel === 'email' && r.verified);
  const p = v && await deps.get(POST_PREFIX + v.id);
  if (!route || !p || p.storeId !== v.storeId || p.test || postRevision(p) !== v.revision) return res.status(403).send('この確認リンクは期限切れか更新済みです。最新の案内をご確認ください。');
  let result = '';
  if (req.method === 'POST') {
    const b = req.body || {};
    if (req.headers.origin !== 'https://meo.cantik.co.jp' || b.confirm !== 'yes') return res.status(403).send('確認画面から操作してください。');
    if (b.decision === 'fix' && !String(b.fixText || '').trim()) result = '直したい所を入力してから「直してほしい」を押してください。';
    else {
      const out = await postAction({ id: p.id, revision: v.revision, decision: b.decision, fixText: b.decision === 'fix' ? String(b.fixText) : '', emailScope: { kind: 'store', storeIds: [v.storeId] }, userId: 'メール：' + route.to }, deps);
      result = out.text || '処理結果を確認してください。';
    }
  }
  const latest = await deps.get(POST_PREFIX + v.id) || p;
  const open = latest.status === 'pending' || (latest.status === 'fix_requested');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.send(postPageHtml(latest, { result, open }));
}

export function postPageHtml(p, { result = '', open = true } = {}) {
  return `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${isArticle(p) ? 'ホームページの記事の確認' : 'Googleの投稿の確認'}</title><style>body{font-family:system-ui,sans-serif;color:#0a2e5c;margin:0;padding:20px;line-height:1.8;background:#fff}main{max-width:700px;margin:auto}img{width:100%;height:auto;border:1px solid #dbe3ee}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;border-top:1px solid #ddd;padding:16px 0}textarea{width:100%;box-sizing:border-box;min-height:160px;font:inherit;padding:12px}button{min-height:48px;padding:10px 18px;margin:8px 8px 8px 0;font:inherit;background:#0f4aa2;color:#fff;border:0;border-radius:4px}button.sub{background:#e2e8f0;color:#0a2e5c}.notice{color:#b91c1c;font-weight:bold}p[role=status]{white-space:pre-line;background:#f1f5f9;padding:12px}label{display:block}h1{font-size:22px}h2{font-size:18px}</style><main><h1>${esc(p.store)}の${isArticle(p) ? 'ホームページの記事' : 'Googleの投稿'}</h1>${result ? `<p role="status">${esc(result)}</p>` : ''}<p>今の状態：${esc(STATUS_LABEL[p.status] || p.status)}</p>${isArticle(p) ? `<h2>ホームページの記事</h2>${p.article.coverUrl ? `<img src="${esc(p.article.coverUrl)}" alt="${esc(p.article.title)}の表紙">` : ''}<p>${esc(p.article.title)}</p><p><a href="${esc(p.article.url)}" rel="noopener noreferrer">記事の全文を見る</a></p><p>Googleの投稿はありません。この記事だけのご確認です。</p>` : `<h2>画像</h2><img src="${esc(p.mediaUrl)}" alt="${esc(p.store)}の投稿画像"><h2>投稿する文</h2><pre>${esc(p.summary)}</pre><p>投稿のボタン：${esc(ctaText(p))}</p>`}${p.article && !isArticle(p) ? `<h2>ホームページの記事</h2>${p.article.coverUrl ? `<img src="${esc(p.article.coverUrl)}" alt="${esc(p.article.title)}の表紙">` : ''}<p>${esc(p.article.title)}</p><p><a href="${esc(p.article.url)}" rel="noopener noreferrer">記事の全文を見る</a></p><p>「この内容で公開する」で、Googleの投稿と記事の両方を公開します。</p>` : ''}<p class="notice">${esc(POST_NOTICE)}</p>${open ? `<form method="post"><input type="hidden" name="confirm" value="yes">${p.status === 'pending' ? '<button name="decision" value="ok">この内容で公開する</button>' : ''}<label for="fixText">直したい所（「直してほしい」を押す前に書いてください）</label><textarea id="fixText" name="fixText" maxlength="2000"></textarea><button class="sub" name="decision" value="fix">直してほしい</button>${p.status === 'pending' ? '<button class="sub" name="decision" value="ng">今回は出さない</button>' : ''}</form>` : '<p>この投稿の確認は終わりました。</p>'}<p>株式会社cantik</p></main></html>`;
}
