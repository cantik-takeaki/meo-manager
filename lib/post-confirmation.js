// 週1のGoogle投稿を、出す前に店へ確認してもらう（社長指示 2026-12-03「MEO投稿する前には口コミと同じ形でサムネイルと文章で投稿して問題ないかの確認をすること」）。
// ------------------------------------------------------------------
// 流れ＝登録（post-confirm-queue）→店の通知先（review_confirmation_routes と同じ設定）へ画像つきカードか確認ページのメール
//       →「この内容で公開する」でGoogleへ投稿／「直してほしい」で直し待ち／「今回は出さない」で取りやめ
//       →通知が全部届いてから72時間、承認待ちのままなら公開（cron-post-autopublish・承認例外⑥の確認つきの形）。
// 守ること：KV `post_confirmation_enabled` が true のときだけ動く。押した瞬間に状態を記録し二重投稿しない。
//           通知先の無い店・停止中・契約終了の店には送らない。試験（testTo）は社内の確認グループにだけ送り、Googleには出さない。
// 口コミの確認（rv_pending_*）とはキーもボタンの形（pc=）も分け、口コミ側の動きは変えない。
import crypto from 'node:crypto';
import { isConfirmExempt } from './confirm-exempt.js';

export const POST_PREFIX = 'post_pending_';
export const POST_ENABLED_KEY = 'post_confirmation_enabled';
export const POST_WEEK_PREFIX = 'post_week_';
export const POST_FIX_SLOT_PREFIX = 'post_fix_slot_';
export const POST_AUTOPUBLISH_HOURS = 72;
export const POST_NOTICE = 'ご連絡が無ければ、火曜日の10時以降に公開します。直す所があればお知らせください。';
// 2026-12-15 社長「投稿は全て火曜に統一して」：カードの週の火曜10:00（日本時間）を過ぎ、通知から18時間たてば公開する。72時間は遅れたカードの受け皿。
export const POST_WEDNESDAY_MIN_HOURS = 18;
export function publishDayOf(week) {
  const m = String(week || '').match(/(\d{4})(\d{2})(\d{2})$/);
  if (!m) return NaN;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCMonth() !== +m[2] - 1) return NaN;
  const add = (2 - d.getUTCDay() + 7) % 7;
  return Date.UTC(+m[1], +m[2] - 1, +m[3] + add, 1, 0); // 火曜10:00 JST
}
export const CTA_TYPES = ['BOOK', 'ORDER', 'SHOP', 'LEARN_MORE', 'SIGN_UP', 'CALL'];
export const CTA_LABEL = { BOOK: '予約', ORDER: 'オンライン注文', SHOP: '購入', LEARN_MORE: '詳細', SIGN_UP: '登録', CALL: '電話' };
export const STATUS_LABEL = {
  pending: '承認待ち', publishing: '投稿処理中', published: '承認済み・投稿済み', fix_requested: '直し待ち', rejected: '送らない',
  needs_check: '投稿結果の確認待ち', failed: '投稿失敗', blocked: '止めた', skipped_duplicate: '同じ本文がGoogleにあるため出さなかった', test_approved: '試験（承認の操作のみ）',
};

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
export const storeIdOf = v => String(v || '').match(/(?:^|[_/])(\d+)$/)?.[1] || '';
export const postId = (storeId, week, test = false) => sha(['post', storeId, week, test ? 'test' : ''].join(':')).slice(0, 10);
// 2026-12-04 社長指示「SEO記事もラクラクMEO側に寄せて」。記事（店のサイトの確認ページ）を同じカードに載せる。
//   記事の無い登録は、版の計算を前と同じにする（送り済みのカードのボタンを壊さない）。
export const postRevision = p => sha(JSON.stringify([p.id, p.storeId, p.locationName, p.week, p.summary, p.mediaUrl, p.callToActionType, p.callToActionUrl || '',
  ...(p.article ? [p.article.title, p.article.url, p.article.coverUrl || ''] : [])])).slice(0, 16);
export const fixSlotKey = (groupId, userId) => POST_FIX_SLOT_PREFIX + sha(JSON.stringify(['post', groupId || '', userId || ''])).slice(0, 32);
const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/u;
const message = text => ({ text, messages: [{ type: 'text', text }] });
// 契約終了の2店は停止一覧の更新前でも送らない（_review_line.js の unavailableCard と同じ番号）。
const ENDED = ['12710891692154182344', '3635533343268879986', '14984985453847878910'];
export const unavailableStore = (storeId, paused = []) => ENDED.includes(storeId) || paused.some(v => String(v.lid) === storeId);

/** 登録の入力を確かめて整える。合わなければ日本語の理由で止める。 */
export function normalizePostInput(b = {}) {
  const storeId = storeIdOf(b.locationName || b.storeId);
  if (!storeId) throw new Error('店（locationName か店ID）を指定してください。');
  // 2026-12-04 社長指示「下書きに戻した10本も確認カードに載せて」。記事だけのカード（Googleの投稿なし）。
  if (b.articleOnly === true) {
    const week = String(b.week || '').trim();
    if (!/^[0-9A-Za-z_-]{1,40}$/.test(week)) throw new Error('週の識別子（英数字）を指定してください。');
    const article = normalizeArticle(b.article);
    if (!article) throw new Error('記事だけのカードには記事を指定してください。');
    return { storeId, articleOnly: true, summary: '', mediaUrl: '', callToActionType: '', callToActionUrl: '', week, testTo: b.testTo ? String(b.testTo).trim() : '', article,
      store: String(b.store || '').trim().slice(0, 80), slug: String(b.slug || '').trim().slice(0, 60) };
  }
  const summary = String(b.summary || '').replace(/\r\n/g, '\n').trim();
  if (!summary || [...summary].length > 1500) throw new Error('本文を1文字以上1,500文字以内で指定してください。');
  if (EMOJI.test(summary)) throw new Error('本文に絵文字があります。');
  const mediaUrl = String(b.mediaUrl || '').trim();
  if (!/^https:\/\/[^\s]+$/i.test(mediaUrl) || mediaUrl.length > 1000) throw new Error('画像の公開URL（https）を指定してください。');
  const callToActionType = String(b.callToActionType || '').trim().toUpperCase();
  if (!CTA_TYPES.includes(callToActionType)) throw new Error('ボタンの種類を指定してください。');
  const callToActionUrl = callToActionType === 'CALL' ? '' : String(b.callToActionUrl || '').trim();
  if (callToActionType !== 'CALL' && (!/^https?:\/\/[^\s]+$/i.test(callToActionUrl) || callToActionUrl.length > 1000)) throw new Error('ボタンのリンク先を指定してください。');
  const week = String(b.week || '').trim();
  if (!/^[0-9A-Za-z_-]{1,40}$/.test(week)) throw new Error('週の識別子（英数字）を指定してください。');
  const testTo = b.testTo ? String(b.testTo).trim() : '';
  const article = normalizeArticle(b.article);
  return { storeId, summary, mediaUrl, callToActionType, callToActionUrl, week, testTo, replace: b.replace === true, silent: b.silent === true, article, store: String(b.store || '').trim().slice(0, 80), slug: String(b.slug || '').trim().slice(0, 60) };
}

/** 店のサイトの記事（任意）。題・確認ページのURL・表紙の画像。無ければ null。 */
export function normalizeArticle(a) {
  if (!a) return null;
  const title = String(a.title || '').replace(/\s+/g, ' ').trim();
  if (!title || [...title].length > 120) throw new Error('記事の題を1文字以上120文字以内で指定してください。');
  // 2026-12-04 記事の題の「★4.8」（評価の星）は絵文字ではない。★☆だけ外して判定する（Googleの投稿文の判定は変えない）
  if (EMOJI.test(title.replace(/[\u2605\u2606]/g, ''))) throw new Error('記事の題に絵文字があります。');
  const url = String(a.url || '').trim();
  if (!/^https:\/\/[^\s]+$/i.test(url) || url.length > 1000) throw new Error('記事の確認ページのURL（https）を指定してください。');
  const coverUrl = String(a.coverUrl || '').trim();
  if (coverUrl && (!/^https:\/\/[^\s]+$/i.test(coverUrl) || coverUrl.length > 1000)) throw new Error('記事の表紙の公開URL（https）を指定してください。');
  return { title, url, ...(coverUrl ? { coverUrl } : {}) };
}

/** 確認先。試験は社内の確認グループだけ。店は照合済みの通知先だけ。 */
function targetsFor(v, routes, central) {
  if (v.testTo) {
    if (!central?.group || v.testTo !== central.group) throw new Error('試験の送り先は社内の確認グループだけ指定できます。');
    return [{ channel: 'line', to: central.group }];
  }
  return (routes?.routes || []).filter(r => r.storeId === v.storeId && r.verified && Number.isFinite(Date.parse(r.verifiedAt)) && ['line', 'email'].includes(r.channel))
    .map(r => ({ channel: r.channel, to: r.to }));
}

const sameContent = (p, v) => p.summary === v.summary && p.mediaUrl === v.mediaUrl && p.callToActionType === v.callToActionType && (p.callToActionUrl || '') === v.callToActionUrl
  && JSON.stringify(p.article || null) === JSON.stringify(v.article || null);

/**
 * 投稿の確認を登録し、店の通知先へ送る。
 * deps = { get, set, cas, managed, paused, routes, central, line, email, now }
 *   line / email は ({record, to, retryKey}) => {accepted, notSent?, reason?} を返す送信処理（試験では差し替える）。
 */
export async function queuePost(input, deps) {
  const now = deps.now || (() => new Date().toISOString());
  if (await deps.get(POST_ENABLED_KEY) !== true) return { skipped: '投稿の事前確認は無効です（post_confirmation_enabled）。', sent: 0 };
  const v = normalizePostInput(input);
  const loc = (deps.managed || []).find(m => storeIdOf(m.locationName || m.locId) === v.storeId);
  if (!loc || !loc.locationName) return { skipped: '稼働店舗を照合できません。', sent: 0 };
  if (unavailableStore(v.storeId, deps.paused || [])) return { skipped: '運用停止中か契約終了の店のため送りません。', sent: 0 };
  const targets = targetsFor(v, deps.routes, deps.central);
  // 確認不要の4店（社長 2026-12-05）は通知先なしで登録し、火曜の公開に乗せる。
  if (!targets.length && (v.testTo || !isConfirmExempt(v.storeId))) return { skipped: '店の通知先が登録されていないため送りません。', sent: 0 };
  const id = postId(v.storeId, v.week, !!v.testTo), key = POST_PREFIX + id;
  let rec = await deps.get(key);
  if (rec) {
    // 2026-12-16 社長「先方には連絡しなくていい」。承認待ちの中身を差し替えるだけで、店へは送り直さない。届いた時刻（3日の起点）も変えない。
    if (v.replace && v.silent && rec.status === 'pending' && !sameContent(rec, v)) {
      const next = { ...rec, summary: v.summary, mediaUrl: v.mediaUrl, callToActionType: v.callToActionType, callToActionUrl: v.callToActionUrl, article: v.article || rec.article || null,
        history: [...(rec.history || []), { at: now(), summary: rec.summary, mediaUrl: rec.mediaUrl, silent: true }].slice(-10) };
      if (!await deps.cas(key, rec, next)) return { duplicate: true, id, text: '別の操作が先に反映されました。読み直してください。', sent: 0 };
      return { id, replaced: true, sent: 0, notifiedAt: next.notifiedAt || null };
    }
    // 直し待ちの店は、直した版で送り直す（数え直す）。それ以外は同じ店・同じ週の二重登録を止める。
    // 2026-12-08 承認待ちのうちに当社が中身を直した版へ入れ替える（replace:true）。前のカードは版が変わるので押しても通らない。
    if ((rec.status === 'fix_requested' || (v.replace && rec.status === 'pending')) && !sameContent(rec, v)) {
      const next = { ...rec, summary: v.summary, mediaUrl: v.mediaUrl, callToActionType: v.callToActionType, callToActionUrl: v.callToActionUrl, article: v.article || null,
        status: 'pending', createdAt: now(), notifiedAt: null, deliveries: {}, targets,
        history: [...(rec.history || []), { at: now(), summary: rec.summary, mediaUrl: rec.mediaUrl, fixRequests: rec.fixRequests || [] }].slice(-10), fixRequests: [] };
      if (!await deps.cas(key, rec, next)) return { duplicate: true, id, text: '別の操作が先に反映されました。読み直してください。' };
      rec = next;
    } else if (rec.status !== 'pending' || rec.notifiedAt || !sameContent(rec, v)) {
      return { duplicate: true, id, status: rec.status, text: '同じ店・同じ週の投稿は登録済みです。内容は変えていません。', sent: 0 };
    }
  } else {
    rec = { id, kind: v.articleOnly ? 'article' : 'post', test: !!v.testTo, storeId: v.storeId, locationName: loc.locationName, store: v.store || loc.title || '', slug: v.slug,
      week: v.week, summary: v.summary, mediaUrl: v.mediaUrl, callToActionType: v.callToActionType, callToActionUrl: v.callToActionUrl, article: v.article || null,
      topicType: 'STANDARD', status: 'pending', createdAt: now(), notifiedAt: null, targets, deliveries: {} };
    if (!await deps.cas(key, null, rec)) return { duplicate: true, id, text: '同じ店・同じ週の登録が先に反映されました。', sent: 0 };
    const wk = POST_WEEK_PREFIX + v.week, ids = await deps.get(wk) || [];
    if (!ids.includes(id)) await deps.set(wk, [...ids, id]);
    const weeks = await deps.get('post_weeks') || [];
    if (!weeks.includes(v.week)) await deps.set('post_weeks', [...weeks, v.week].slice(-60));
  }
  return deliverPost(key, deps);
}

/** 届いていない通知先にだけ送る。結果の分からない送信は送り直さない。全部届いた時刻を notifiedAt にする（3日の起点）。 */
export async function deliverPost(key, deps) {
  const now = deps.now || (() => new Date().toISOString());
  const out = { id: null, sent: 0, failed: [], notifiedAt: null };
  let rec = await deps.get(key);
  out.id = rec?.id;
  if (!rec || rec.status !== 'pending') return { ...out, skipped: '承認待ちではありません。' };
  const revision = postRevision(rec);
  for (const t of rec.targets || []) {
    const dk = t.channel + ':' + t.to;
    const prev = rec.deliveries?.[dk];
    if (prev?.status === 'accepted' && prev.revision === revision) continue;
    if (prev && prev.revision === revision && prev.status !== 'not_sent') { out.failed.push([t.channel, '前回の送信結果を確認してください。']); continue; }
    const transport = deps[t.channel];
    if (!transport) { out.failed.push([t.channel, '送信経路が未設定です。']); continue; }
    const lease = { ...rec, deliveries: { ...rec.deliveries, [dk]: { status: 'sending', revision, at: now() } } };
    if (!await deps.cas(key, rec, lease)) { out.failed.push([t.channel, '別の処理が進行中です。']); rec = await deps.get(key); continue; }
    let r;
    try { r = await transport({ record: lease, to: t.to, retryKey: retryUuid(lease.id + ':' + revision + ':' + dk) }); }
    catch { r = { accepted: false, reason: '通信結果を確認できませんでした。' }; }
    const status = r.accepted ? 'accepted' : r.notSent ? 'not_sent' : 'needs_check';
    const done = { ...lease, deliveries: { ...lease.deliveries, [dk]: { status, revision, at: now(), reason: r.reason || '' } } };
    await deps.cas(key, lease, done);
    rec = done;
    if (r.accepted) out.sent++; else out.failed.push([t.channel, r.reason || '送信結果の確認待ち']);
  }
  const all = (rec.targets || []).every(t => rec.deliveries?.[t.channel + ':' + t.to]?.status === 'accepted' && rec.deliveries[t.channel + ':' + t.to].revision === revision);
  if (all && !rec.notifiedAt) {
    const next = { ...rec, notifiedAt: now() };
    if (await deps.cas(key, rec, next)) rec = next;
  }
  out.notifiedAt = rec.notifiedAt;
  out.test = !!rec.test;
  return out;
}

export function retryUuid(seed) {
  const h = sha(seed);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** 操作できる範囲。社内の確認グループは全店、店のグループは自店だけ、メールは署名に入った店だけ。 */
export function postScope(input, routes, central) {
  if (input.emailScope) return input.emailScope;
  const group = input.sourceType === 'group' && input.groupId;
  if (group && group === central?.group) return { kind: 'staff', storeIds: null };
  if (!group) return null;
  const ids = (routes?.routes || []).filter(r => r.channel === 'line' && r.to === group && r.verified && Number.isFinite(Date.parse(r.verifiedAt))).map(r => r.storeId);
  return ids.length ? { kind: 'store', storeIds: ids } : null;
}
const inScope = (p, scope) => !!p && !!scope && (scope.kind === 'staff' || (!p.test && scope.storeIds.includes(p.storeId)));

/**
 * 承認・直す・送らない（LINEのボタンとメールの確認ページ）と、直す内容の文（LINEの次の発言・メールの入力欄）。
 * deps = { get, set, cas, routes, central, paused, publish, notifyStaff, now }
 */
export async function postAction(input, deps) {
  const now = deps.now || (() => new Date().toISOString());
  if (await deps.get(POST_ENABLED_KEY) !== true) return message('投稿の確認は現在受け付けていません。');
  const scope = postScope(input, deps.routes, deps.central);
  if (input.action === 'text') {
    // 「直してほしい」を押した人の15分以内の次の発言だけを、直す内容として受け取る。普段の会話は無視する。
    const slotKey = fixSlotKey(input.groupId, input.userId), slot = await deps.get(slotKey);
    if (!slot || !input.userId || Date.parse(now()) - Date.parse(slot.at) > 15 * 60000) return { ignore: true };
    await deps.set(slotKey, null);
    return addFixRequest(slot.id, String(input.text || ''), input.userId, scope, deps, now);
  }
  if (!scope) return message('このトークでは投稿の確認操作をご利用いただけません。');
  const id = String(input.id || '');
  if (!/^[0-9a-f]{10}$/.test(id)) return message('確認番号が正しくありません。');
  const key = POST_PREFIX + id, p = await deps.get(key);
  if (!inScope(p, scope)) return message('この店の確認対象が見つかりません。');
  if (unavailableStore(p.storeId, deps.paused || [])) return message('運用停止中の店のため、この投稿は出しません。');
  if (input.revision !== postRevision(p)) return message('投稿の内容が更新されています。\n最新の確認カードから操作してください。');
  if (!input.userId && !input.emailScope) return message('操作した方を確認できませんでした。');
  const by = input.userId || 'メール確認', at = now(), decision = input.decision;
  if (decision === 'fix') {
    if (!['pending', 'fix_requested'].includes(p.status)) return message('この投稿は処理済みです。\n直す所があればこのトークに書いてお送りください。');
    const next = p.status === 'fix_requested' ? p : { ...p, status: 'fix_requested', fixRequestedAt: at, fixRequestedBy: by };
    if (next !== p && !await deps.cas(key, p, next)) return message('別の操作が先に反映されました。');
    if (input.fixText) return addFixRequest(id, input.fixText, by, scope, deps, now);
    if (input.groupId && input.userId) await deps.set(fixSlotKey(input.groupId, input.userId), { id, at });
    return message('承知しました。\nこのトークに直したい所を書いてお送りください（15分以内）。\n直したものを改めてお送りします。\nGoogleにはまだ投稿していません。');
  }
  if (p.status !== 'pending') return message('この投稿は処理済みです（' + (STATUS_LABEL[p.status] || p.status) + '）。');
  if (decision === 'ng') {
    if (!await deps.cas(key, p, { ...p, status: 'rejected', rejectedAt: at, by })) return message('別の操作が先に反映されました。');
    return message('今回の投稿は出さないことにしました。\nGoogleには投稿していません。');
  }
  if (decision !== 'ok') return message('操作を確認できませんでした。');
  if (p.test) {
    if (!await deps.cas(key, p, { ...p, status: 'test_approved', approvedAt: at, by })) return message('別の操作が先に反映されました。');
    return message('試験の承認を受け付けました。\nGoogleには投稿していません。');
  }
  // 押した瞬間に記録する（同時に押されても、3日の公開と重なっても1回だけ出す）
  const sending = { ...p, status: 'publishing', approvedAt: at, by };
  if (!await deps.cas(key, p, sending)) return message('別の操作が先に反映されました。');
  return message(await finishPublish(key, sending, deps, now));
}

async function addFixRequest(id, text, by, scope, deps, now) {
  const key = POST_PREFIX + id, p = await deps.get(key);
  const clean = text.replace(/\r\n/g, '\n').trim().slice(0, 2000);
  if (!inScope(p, scope)) return message('この店の確認対象が見つかりません。');
  if (!clean) return message('直したい所を書いてお送りください。');
  if (p.status !== 'fix_requested') return message('この投稿は処理済みです（' + (STATUS_LABEL[p.status] || p.status) + '）。');
  const next = { ...p, fixRequests: [...(p.fixRequests || []), { at: now(), by, text: clean }].slice(-20) };
  if (!await deps.cas(key, p, next)) return message('別の操作が先に反映されました。もう一度お送りください。');
  try { await deps.notifyStaff?.(next, clean); } catch { /* 当社への知らせが落ちても、記録は残っているので一覧で分かる */ }
  return message('直す内容を受け付けました。\n当社で直してから改めてお送りします。\nGoogleにはまだ投稿していません。');
}

async function finishPublish(key, sending, deps, now) {
  let r;
  // 記事だけのカードはGoogleに何も出さない。承認（か3日）を記録し、記事は当社の道具が店のサイトに出す。
  if (sending.kind === 'article') r = { status: 'published', text: '記事の公開を受け付けました。\nホームページへの掲載は当社が行います。' };
  else try { r = await deps.publish(sending); } catch { r = { status: 'needs_check', text: '投稿結果を確認できませんでした。重複を防ぐため自動では出し直しません。' }; }
  await deps.cas(key, sending, { ...sending, status: r.status, resultText: r.text, postName: r.postName || '', searchUrl: r.searchUrl || '', doneAt: now() });
  return r.text;
}

/** 3日で公開してよいか。理由が空なら公開してよい。 */
export function postAutoPublishable(p, now) {
  if (!p || p.status !== 'pending' || p.test) return '承認待ちではない';
  const exempt = isConfirmExempt(p.storeId || p.locationName);
  const base = p.notifiedAt || (exempt ? p.createdAt : null);
  if (!base) return '店への通知が届いた記録が無い';
  const at = Date.parse(base);
  if (!Number.isFinite(at)) return '3日たっていない';
  if (now - at >= POST_AUTOPUBLISH_HOURS * 3600000) return '';
  const wed = publishDayOf(p.week);
  // 2026-12-16 社長「水曜9時に確認、土曜公開」。店へ送った投稿は3日（72時間）待つ。公開日の前倒しは確認不要の店だけ
  if (exempt && Number.isFinite(wed) && now >= wed) return '';
  return '3日たっていない';
}

/** 通知が届いてから72時間、承認待ちのままの投稿だけを出す。 deps = { scanKeys, get, cas, paused, publish, now, max, dryRun } */
export async function autoPublishPosts(deps) {
  const raw = deps.now ? deps.now() : Date.now();
  const nowMs = typeof raw === 'number' ? raw : Date.parse(raw);
  const iso = () => new Date(nowMs).toISOString();
  const out = { checked: 0, published: [], failed: [], held: [], due: [] };
  if (await deps.get(POST_ENABLED_KEY) !== true) return { ...out, skipped: '投稿の事前確認は無効です（post_confirmation_enabled）。' };
  const max = deps.max ?? 20;
  out.verified = [];
  out.recovered = [];
  // 2026-12-17 明洞：まとめて出した回が60秒の上限で切れ、Googleには出たのに記録が「投稿処理中」のまま残った。
  // 実時間で40秒を過ぎたら新しく出さずに終え、残りは次の回（10分おきに3回と昼）に回す。
  const clock = deps.clock || Date.now, started = clock(), budget = deps.budgetMs ?? 40000;
  const timeUp = () => clock() - started > budget;
  for (const key of await deps.scanKeys(POST_PREFIX + '*')) {
    if (out.published.length + out.failed.length >= max) break;
    if (timeUp()) { out.deferred = '時間の上限が近いので、残りは次の回に回した'; break; }
    const p = await deps.get(key);
    // 「投稿処理中」のまま10分を過ぎた記録は、途中で切れたもの。出し直しは二重投稿の判定を通すので、出ていれば読み直すだけになる
    if (p?.status === 'publishing' && !p.test && !deps.dryRun && nowMs - Date.parse(p.approvedAt || 0) > 10 * 60000) {
      let r;
      try { r = await deps.publish(p); } catch { continue; }
      const next = r.status === 'skipped_duplicate'
        ? { ...p, status: 'needs_check', postName: r.postName || '', searchUrl: r.searchUrl || '', resultText: p.store + '\n途中で止まった記録を読み直しました。Googleには投稿済みです。', doneAt: iso() }
        : { ...p, status: r.status, resultText: r.text, postName: r.postName || '', searchUrl: r.searchUrl || '', doneAt: iso() };
      if (await deps.cas(key, p, next)) out.recovered.push([p.store, next.status]);
      continue;
    }
    // 受け付け済みで公開の確認がまだのものは、読み返すだけ（出し直さない）
    if (p?.status === 'needs_check' && p.postName && deps.verify && !deps.dryRun) {
      const v = await deps.verify(p).catch(() => false);
      if (v === 'rejected') {
        // 却下は数え直さず「投稿失敗」にして見張りに出す。出し直しは当社が中身を直してから（review-records の postReopen）
        if (await deps.cas(key, p, { ...p, status: 'failed', rejectedAt: iso(), resultText: p.store + '\nGoogleが投稿を却下しました。画像か本文を直して出し直す必要があります。' })) out.failed.push([p.store, 'rejected', 'Googleが却下']);
      } else if (v === true && await deps.cas(key, p, { ...p, status: 'published', verifiedAt: iso(), resultText: p.store + '\nあとから読み返して、公開と本文の一致を確かめました。' })) out.verified.push([p.store, p.week]);
      continue;
    }
    if (!p || p.status !== 'pending' || p.test) continue;
    out.checked++;
    if (unavailableStore(p.storeId, deps.paused || [])) { out.held.push([p.store, '運用停止中か契約終了']); continue; }
    // 2026-12-17 社長「投稿できていないのは投稿してしまって 先方に連絡はしないでいい」。force は通知と待ちを飛ばす（停止中の店は上で止める）
    const why = deps.force ? '' : postAutoPublishable(p, nowMs);
    if (why) { if (why !== '3日たっていない') out.held.push([p.store, why]); continue; }
    if (deps.dryRun) { out.due.push([p.store, p.week, p.notifiedAt]); continue; }
    const sending = { ...p, status: 'publishing', by: deps.force ? 'force-20261217' : 'auto-3days', approvedAt: iso() };
    if (!await deps.cas(key, p, sending)) continue;
    const text = await finishPublish(key, sending, deps, iso);
    const after = await deps.get(key);
    (after?.status === 'published' ? out.published : out.failed).push([p.store, after?.status || 'needs_check', text]);
  }
  return out;
}

/** 週ごと・店ごとの状態。 deps = { get, getMany } */
export async function postInventory({ week } = {}, deps) {
  const weeks = week ? [week] : (await deps.get('post_weeks') || []);
  const out = {};
  for (const w of weeks) {
    const ids = await deps.get(POST_WEEK_PREFIX + w) || [];
    const recs = ids.length ? await deps.getMany(ids.map(id => POST_PREFIX + id)) : [];
    out[w] = recs.filter(Boolean).map(p => ({
      id: p.id, store: p.store, storeId: p.storeId, slug: p.slug || '', test: !!p.test, status: p.status,
      label: p.status === 'published' && p.by === 'auto-3days' ? '3日で公開' : (STATUS_LABEL[p.status] || p.status),
      notifiedAt: p.notifiedAt || null, dueAt: p.notifiedAt ? new Date(Date.parse(p.notifiedAt) + POST_AUTOPUBLISH_HOURS * 3600000).toISOString() : null,
      deliveries: Object.fromEntries(Object.entries(p.deliveries || {}).map(([k, d]) => [k.split(':')[0], d.status])),
      by: p.by || '', postName: p.postName || '', resultText: p.resultText || '', fixRequests: p.fixRequests || [],
      approvedAt: p.approvedAt || null, article: p.article || null, articleOnly: p.kind === 'article',
      // 記事を店のサイトに出してよいか（店が承認したか、3日たって公開の処理に入った）。直し待ち・送らない・試験は出さない。
      articlePublishable: !!(p.article && !p.test && p.approvedAt && !['pending', 'fix_requested', 'rejected', 'blocked'].includes(p.status)),
    }));
  }
  return { weeks: out };
}
