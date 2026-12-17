// Googleの投稿（localPosts）に渡す中身。api/posts.js の「投稿作成」（POST）と同じ組み立てにしてある。
// posts.js は Instagram の審査中のため直接は変えず、ここに同じ形を置いた（tests/post-confirmation.test.js で両者の一致を確かめる）。
export function buildLocalPostBody({ summary, callToActionType, callToActionUrl, topicType, mediaUrl }) {
  return {
    topicType: topicType || 'STANDARD',
    summary,
    ...(callToActionType && {
      callToAction: { actionType: callToActionType, url: callToActionUrl },
    }),
    ...(mediaUrl && /^https?:\/\//i.test(mediaUrl) && {
      media: [{ mediaFormat: 'PHOTO', sourceUrl: mediaUrl }],
    }),
  };
}

const norm = s => String(s || '').replace(/\s+/g, '');

/**
 * 確認の済んだ投稿をGoogleへ出し、読み返して本文の一致と公開（LIVE）を確かめる。
 * deps = { managed, paused, unavailable, token(loc), request(fetch), log(entry) }
 * 返す status：published／skipped_duplicate／needs_check／failed／blocked
 */
export async function publishLocalPost(p, deps) {
  const request = deps.request || fetch;
  if (p.test) return { status: 'blocked', text: '試験の登録はGoogleへ投稿できません。' };
  if (deps.unavailable(p.storeId)) return { status: 'blocked', text: '運用停止中か契約終了の店のため投稿しませんでした。' };
  const loc = (deps.managed || []).find(m => m.locationName === p.locationName);
  if (!loc) return { status: 'blocked', text: '契約店舗を照合できないため投稿しませんでした。' };
  const token = await deps.token(loc);
  if (!token) return { status: 'failed', text: 'Googleの接続を確認できないため投稿しませんでした。' };
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const base = 'https://mybusiness.googleapis.com/v4/' + p.locationName + '/localPosts';
  // 同じ本文がすでにGoogleにあれば出さない（人の手で先に出した・前回の結果が不明だった場合の二重投稿を防ぐ）
  const list = await request(base + '?pageSize=100', { headers, signal: AbortSignal.timeout(10000) });
  if (!list.ok) return { status: 'failed', text: 'Googleの投稿一覧を確認できないため投稿しませんでした。' };
  // 2026-12-17 Googleに却下された投稿は表に出ていないので、同じ本文でも二重に数えない（健美苑の出し直しが止まった）
  const existing = ((await list.json()).localPosts || []).find(x => x.state !== 'REJECTED' && norm(x.summary) === norm(p.summary));
  if (existing) return { status: 'skipped_duplicate', postName: existing.name, searchUrl: existing.searchUrl || '', text: `${p.store}\n同じ本文がGoogleにすでにあるため、二重には投稿しませんでした。` };
  const body = buildLocalPostBody({ summary: p.summary, topicType: p.topicType, mediaUrl: p.mediaUrl,
    callToActionType: p.callToActionType, callToActionUrl: p.callToActionType === 'CALL' ? undefined : p.callToActionUrl });
  const r = await request(base, { method: 'POST', headers, body: JSON.stringify({ languageCode: 'ja', ...body }), signal: AbortSignal.timeout(20000) });
  let data = {};
  try { data = await r.json(); } catch { /* 下で結果不明として扱う */ }
  if (r.status >= 400 && r.status < 500) return { status: 'failed', text: `${p.store}\nGoogleが投稿を受け付けませんでした（${String(data.error?.message || r.status).slice(0, 120)}）。` };
  if (!r.ok || !data.name) return { status: 'needs_check', text: `${p.store}\nGoogleへの投稿結果を確認する必要があります。重複を防ぐため自動では出し直しません。` };
  const back = await request('https://mybusiness.googleapis.com/v4/' + data.name, { headers, signal: AbortSignal.timeout(10000) }).catch(() => null);
  const live = back?.ok ? await back.json().catch(() => ({})) : {};
  await deps.log?.({ at: new Date().toISOString(), store: p.store, week: p.week, postName: data.name, by: p.by || '' });
  if (String(live.summary || '').trim() !== p.summary.trim() || live.state !== 'LIVE')
    return { status: 'needs_check', postName: data.name, searchUrl: data.searchUrl || '', text: `${p.store}\nGoogleが投稿を受け付けました。公開と本文の一致の確認はまだです。` };
  return { status: 'published', postName: data.name, searchUrl: live.searchUrl || data.searchUrl || '', text: `${p.store}\nGoogleへの投稿が完了しました。\n読み返して、公開と本文の一致を確かめました。` };
}

/** 「受け付けたが公開の確認がまだ」の投稿を読み返すだけ（出し直しはしない）。Googleは公開まで数分かかることがある。 */
export async function verifyLocalPost(p, deps) {
  const request = deps.request || fetch;
  const loc = (deps.managed || []).find(m => m.locationName === p.locationName);
  if (!p.postName || !loc) return false;
  const token = await deps.token(loc);
  const r = await request('https://mybusiness.googleapis.com/v4/' + p.postName, { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(10000) }).catch(() => null);
  const live = r?.ok ? await r.json().catch(() => ({})) : {};
  // 2026-12-17 健美苑の投稿がGoogleに却下され、確認待ちのまま止まっていた。却下は 'rejected' で返す
  if (live.state === 'REJECTED') return 'rejected';
  return String(live.summary || '').trim() === String(p.summary || '').trim() && live.state === 'LIVE';
}
