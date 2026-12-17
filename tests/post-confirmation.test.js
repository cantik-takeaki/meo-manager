import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { queuePost, postAction, autoPublishPosts, postInventory, postRevision, postId, POST_PREFIX, POST_ENABLED_KEY, POST_NOTICE } from '../lib/post-confirmation.js';
import { postBubble, postContents, signPostAccess, verifyPostAccess, postConfirmationPage, postEmail, postPageUrl } from '../lib/post-confirmation-view.js';
import { buildLocalPostBody, publishLocalPost } from '../lib/gbp-local-post.js';
import { signEmailAccess } from '../lib/review-confirmation-mail.js';

const H = 3600000, T0 = Date.parse('2026-12-08T01:00:00Z');
const storeGroup = 'C' + 'a'.repeat(32), otherGroup = 'C' + 'b'.repeat(32), staffGroup = 'C' + 'c'.repeat(32);
const routes = { version: 1, enabled: true, routes: [
  { storeId: '111', channel: 'line', to: storeGroup, verified: true, source: '照合済み', verifiedAt: '2026-11-17T00:00:00Z' },
  { storeId: '222', channel: 'line', to: otherGroup, verified: true, source: '照合済み', verifiedAt: '2026-11-17T00:00:00Z' },
  { storeId: '333', channel: 'email', to: 'shop@example.jp', verified: true, source: '照合済み', verifiedAt: '2026-11-17T00:00:00Z' },
] };
const managed = ['111', '222', '333', '444', '555'].map(n => ({ locationName: 'accounts/9/locations/' + n, title: '試験店' + n }));
const input = { locationName: 'accounts/9/locations/111', summary: '新橋の試験店から今週のお知らせです。\n宴会コースのご予約を承っております。', mediaUrl: 'https://cantik.co.jp/wp-content/uploads/test.jpg', callToActionType: 'BOOK', callToActionUrl: 'https://example.jp/yoyaku', week: '2026w50', slug: 'shiken' };

function fixture({ enabled = true, now = T0 } = {}) {
  const kv = new Map([[POST_ENABLED_KEY, enabled]]);
  const sent = [], published = [], staff = [];
  let clock = now;
  const deps = {
    get: async k => kv.has(k) ? structuredClone(kv.get(k)) : null,
    set: async (k, v) => { kv.set(k, structuredClone(v)); },
    getMany: async ks => ks.map(k => kv.has(k) ? structuredClone(kv.get(k)) : null),
    cas: async (k, old, next) => { if (JSON.stringify(kv.get(k) ?? null) !== JSON.stringify(old)) return false; kv.set(k, structuredClone(next)); return true; },
    scanKeys: async m => [...kv.keys()].filter(k => k.startsWith(m.replace('*', ''))),
    managed, paused: [{ lid: '444' }], routes, central: { group: staffGroup },
    line: async x => { sent.push(['line', x.to, x.record.id, postContents(x.record)]); return { accepted: true }; },
    email: async x => { sent.push(['email', x.to, x.record.id]); return { accepted: true }; },
    publish: async p => { published.push(p.id); return { status: 'published', postName: 'accounts/9/locations/111/localPosts/1', text: '投稿が完了しました。' }; },
    notifyStaff: async (p, t) => { staff.push([p.id, t]); },
    now: () => new Date(clock).toISOString(),
  };
  return { kv, deps, sent, published, staff, tick: h => { clock += h * H; }, ms: () => clock };
}
const decide = (f, id, decision, extra = {}) => f.deps.get(POST_PREFIX + id).then(p => postAction({ sourceType: 'group', groupId: storeGroup, userId: 'U1', id, revision: postRevision(p), decision, ...extra }, f.deps));

test('切り替えが false なら登録・操作・3日の公開のどれも何もしない', async () => {
  const f = fixture({ enabled: false });
  const q = await queuePost(input, f.deps);
  assert.match(q.skipped, /無効/);
  assert.equal(f.sent.length, 0);
  assert.equal([...f.kv.keys()].some(k => k.startsWith(POST_PREFIX)), false);
  const a = await postAction({ sourceType: 'group', groupId: storeGroup, userId: 'U1', id: 'a'.repeat(10), revision: 'x', decision: 'ok' }, f.deps);
  assert.match(a.text, /受け付けていません/);
  const r = await autoPublishPosts({ ...f.deps, now: () => T0 + 100 * H });
  assert.match(r.skipped, /無効/);
  assert.equal(f.published.length, 0);
});

test('登録すると店のグループへ画像つきのカードを送り、3日の案内とボタンが入る', async () => {
  const f = fixture();
  const q = await queuePost(input, f.deps);
  assert.equal(q.sent, 1);
  assert.equal(f.sent[0][1], storeGroup);
  const bubble = f.sent[0][3], json = JSON.stringify(bubble);
  assert.equal(bubble.hero.url, input.mediaUrl);
  assert.ok(json.includes(POST_NOTICE));
  assert.deepEqual(bubble.footer.contents.map(b => b.action.data.split('&')[0]), ['pc=ok', 'pc=fix', 'pc=ng']);
  assert.ok(bubble.footer.contents.every(b => b.action.label.length <= 20));
  const p = f.kv.get(POST_PREFIX + q.id);
  assert.equal(p.status, 'pending');
  assert.equal(p.notifiedAt, new Date(T0).toISOString());
  const inv = await postInventory({ week: '2026w50' }, f.deps);
  assert.equal(inv.weeks['2026w50'][0].label, '承認待ち');
});

test('同じ店・同じ週の二重登録は止め、送り直さない', async () => {
  const f = fixture();
  const a = await queuePost(input, f.deps), b = await queuePost(input, f.deps), c = await queuePost({ ...input, summary: input.summary + '別の文です。' }, f.deps);
  assert.equal(a.id, b.id);
  assert.equal(b.duplicate, true);
  assert.equal(c.duplicate, true);
  assert.equal(f.sent.length, 1);
  assert.equal(f.kv.get(POST_PREFIX + a.id).summary, input.summary);
});

test('通知先が無い店・停止中の店・契約終了の店には送らない', async () => {
  const f = fixture();
  for (const loc of ['accounts/9/locations/555', 'accounts/9/locations/444', 'accounts/9/locations/12710891692154182344']) {
    const r = await queuePost({ ...input, locationName: loc }, { ...f.deps, managed: [...managed, { locationName: 'accounts/9/locations/12710891692154182344', title: '終了店' }] });
    assert.ok(r.skipped, loc);
  }
  assert.equal(f.sent.length, 0);
});

test('メールの店には確認ページのリンクつきで送る', async () => {
  const f = fixture();
  await queuePost({ ...input, locationName: 'accounts/9/locations/333' }, f.deps);
  assert.deepEqual(f.sent.map(x => x.slice(0, 2)), [['email', 'shop@example.jp']]);
  const p = f.kv.get(POST_PREFIX + postId('333', '2026w50'));
  const mail = postEmail(p, postPageUrl('x'));
  assert.ok(mail.text.includes(p.summary) && mail.text.includes(p.mediaUrl) && mail.text.includes(POST_NOTICE));
});

test('試験は社内の確認グループにだけ送り、承認してもGoogleに出さない', async () => {
  const f = fixture();
  await assert.rejects(queuePost({ ...input, testTo: otherGroup }, f.deps), /社内の確認グループ/);
  const q = await queuePost({ ...input, testTo: staffGroup }, f.deps);
  assert.deepEqual(f.sent.map(x => x[1]), [staffGroup]);
  assert.notEqual(q.id, postId('111', '2026w50'));
  const p = f.kv.get(POST_PREFIX + q.id);
  const fromStore = await postAction({ sourceType: 'group', groupId: storeGroup, userId: 'U1', id: q.id, revision: postRevision(p), decision: 'ok' }, f.deps);
  assert.match(fromStore.text, /見つかりません/);
  const r = await postAction({ sourceType: 'group', groupId: staffGroup, userId: 'U1', id: q.id, revision: postRevision(p), decision: 'ok' }, f.deps);
  assert.match(r.text, /Googleには投稿していません/);
  assert.equal(f.published.length, 0);
  f.tick(100);
  await autoPublishPosts(f.deps);
  assert.equal(f.published.length, 0);
});

test('承認するとGoogleへ1回だけ投稿し、同時に押されても二重に出さない', async () => {
  const f = fixture();
  const { id } = await queuePost(input, f.deps);
  await Promise.all(Array.from({ length: 8 }, () => decide(f, id, 'ok')));
  assert.deepEqual(f.published, [id]);
  const p = f.kv.get(POST_PREFIX + id);
  assert.equal(p.status, 'published');
  assert.equal(p.postName, 'accounts/9/locations/111/localPosts/1');
  const again = await decide(f, id, 'ok');
  assert.match(again.text, /処理済み/);
  f.tick(100);
  await autoPublishPosts(f.deps);
  assert.equal(f.published.length, 1);
});

test('別の店のグループからは操作できない', async () => {
  const f = fixture();
  const { id } = await queuePost(input, f.deps);
  const p = f.kv.get(POST_PREFIX + id);
  for (const decision of ['ok', 'fix', 'ng']) {
    const r = await postAction({ sourceType: 'group', groupId: otherGroup, userId: 'U2', id, revision: postRevision(p), decision }, f.deps);
    assert.match(r.text, /見つかりません/);
  }
  assert.equal(f.kv.get(POST_PREFIX + id).status, 'pending');
});

test('直してほしい：直し待ちにして次の発言を記録し、当社へ知らせ、自動では出さない', async () => {
  const f = fixture();
  const { id } = await queuePost(input, f.deps);
  const r = await decide(f, id, 'fix');
  assert.match(r.text, /直したい所/);
  assert.equal(f.kv.get(POST_PREFIX + id).status, 'fix_requested');
  const other = await postAction({ action: 'text', sourceType: 'group', groupId: storeGroup, userId: 'U9', text: '関係ない会話' }, f.deps);
  assert.equal(other.ignore, true);
  const t = await postAction({ action: 'text', sourceType: 'group', groupId: storeGroup, userId: 'U1', text: '料金を4,980円に直してください。' }, f.deps);
  assert.match(t.text, /受け付けました/);
  assert.deepEqual(f.kv.get(POST_PREFIX + id).fixRequests.map(x => x.text), ['料金を4,980円に直してください。']);
  assert.deepEqual(f.staff.map(x => x[0]), [id]);
  const after = await postAction({ action: 'text', sourceType: 'group', groupId: storeGroup, userId: 'U1', text: '雑談です' }, f.deps);
  assert.equal(after.ignore, true);
  assert.match((await decide(f, id, 'ok')).text, /処理済み/);
  f.tick(100);
  await autoPublishPosts(f.deps);
  assert.equal(f.published.length, 0);
  const inv = await postInventory({ week: '2026w50' }, f.deps);
  assert.equal(inv.weeks['2026w50'][0].label, '直し待ち');
});

test('直した版を登録し直すと送り直し、3日を数え直す。古いカードの承認は効かない', async () => {
  const f = fixture();
  const { id } = await queuePost(input, f.deps);
  const old = postRevision(f.kv.get(POST_PREFIX + id));
  await decide(f, id, 'fix');
  f.tick(50);
  const q = await queuePost({ ...input, summary: input.summary + '\n料金は4,980円です。' }, f.deps);
  assert.equal(q.id, id);
  assert.equal(f.sent.length, 2);
  const p = f.kv.get(POST_PREFIX + id);
  assert.equal(p.status, 'pending');
  assert.equal(p.notifiedAt, new Date(T0 + 50 * H).toISOString());
  assert.equal(p.history.length, 1);
  const stale = await postAction({ sourceType: 'group', groupId: storeGroup, userId: 'U1', id, revision: old, decision: 'ok' }, f.deps);
  assert.match(stale.text, /更新されています/);
  f.tick(71);
  assert.equal((await autoPublishPosts(f.deps)).published.length, 0);
  f.tick(2);
  assert.equal((await autoPublishPosts(f.deps)).published.length, 1);
});

test('今回は出さない：送らないにして、3日たっても出さない', async () => {
  const f = fixture();
  const { id } = await queuePost(input, f.deps);
  const r = await decide(f, id, 'ng');
  assert.match(r.text, /出さない/);
  assert.equal(f.kv.get(POST_PREFIX + id).status, 'rejected');
  f.tick(100);
  await autoPublishPosts(f.deps);
  assert.equal(f.published.length, 0);
});

test('3日で公開：通知から72時間たった承認待ちだけを出し、点検だけのときは出さない', async () => {
  const f = fixture();
  const { id } = await queuePost(input, f.deps);
  f.tick(71);
  assert.equal((await autoPublishPosts(f.deps)).published.length, 0);
  f.tick(2);
  const dry = await autoPublishPosts({ ...f.deps, dryRun: true });
  assert.equal(dry.due.length, 1);
  assert.equal(f.published.length, 0);
  const r = await autoPublishPosts(f.deps);
  assert.equal(r.published.length, 1);
  const p = f.kv.get(POST_PREFIX + id);
  assert.equal(p.status, 'published');
  assert.equal(p.by, 'auto-3days');
  assert.equal((await postInventory({ week: '2026w50' }, f.deps)).weeks['2026w50'][0].label, '3日で公開');
  await autoPublishPosts({ ...f.deps, now: () => f.ms() + 10 * H });
  assert.equal(f.published.length, 1);
});

test('通知が届いていないものは3日たっても出さない', async () => {
  const f = fixture();
  const { id } = await queuePost(input, { ...f.deps, line: async () => ({ accepted: false, reason: 'LINE HTTP 500' }) });
  assert.equal(f.kv.get(POST_PREFIX + id).notifiedAt, null);
  f.tick(200);
  const r = await autoPublishPosts(f.deps);
  assert.equal(r.published.length, 0);
  assert.deepEqual(r.held[0][1], '店への通知が届いた記録が無い');
  // 結果の分からない送信は、登録し直しても送り直さない
  await queuePost(input, f.deps);
  assert.equal(f.kv.get(POST_PREFIX + id).deliveries['line:' + storeGroup].status, 'needs_check');
});

test('3日の公開は1日の上限で止まる', async () => {
  const f = fixture();
  for (const w of ['w1', 'w2', 'w3']) await queuePost({ ...input, week: w }, f.deps);
  f.tick(80);
  const r = await autoPublishPosts({ ...f.deps, max: 2 });
  assert.equal(r.published.length, 2);
});

test('Googleへの投稿は posts.js と同じ形で出し、読み返して一致と公開を確かめる', async () => {
  const src = fs.readFileSync(new URL('../api/posts.js', import.meta.url), 'utf8');
  for (const s of ["topicType: topicType || 'STANDARD'", 'callToAction: { actionType: callToActionType, url: callToActionUrl }', "media: [{ mediaFormat: 'PHOTO', sourceUrl: mediaUrl }]"]) assert.ok(src.includes(s), s);
  assert.deepEqual(buildLocalPostBody({ summary: 'a', callToActionType: 'BOOK', callToActionUrl: 'https://x', mediaUrl: 'https://i' }),
    { topicType: 'STANDARD', summary: 'a', callToAction: { actionType: 'BOOK', url: 'https://x' }, media: [{ mediaFormat: 'PHOTO', sourceUrl: 'https://i' }] });
  const p = { id: 'a'.repeat(10), store: '試験店111', storeId: '111', locationName: managed[0].locationName, summary: input.summary, mediaUrl: input.mediaUrl, callToActionType: 'BOOK', callToActionUrl: input.callToActionUrl, topicType: 'STANDARD' };
  const run = async (listed, readBack) => {
    const calls = [];
    const request = async (url, opts = {}) => {
      calls.push([opts.method || 'GET', url, opts.body]);
      if (url.includes('?pageSize')) return Response.json({ localPosts: listed });
      if (opts.method === 'POST') return Response.json({ name: managed[0].locationName + '/localPosts/9', state: 'LIVE' });
      return Response.json(readBack);
    };
    const r = await publishLocalPost(p, { managed, unavailable: () => false, token: async () => 'tok', request });
    return { r, calls };
  };
  const ok = await run([], { summary: input.summary, state: 'LIVE' });
  assert.equal(ok.r.status, 'published');
  assert.deepEqual(JSON.parse(ok.calls[1][2]), { languageCode: 'ja', ...buildLocalPostBody(p) });
  assert.equal((await run([{ summary: input.summary.replace('\n', ' '), name: 'x' }], {})).r.status, 'skipped_duplicate');
  assert.equal((await run([], { summary: '別の本文', state: 'LIVE' })).r.status, 'needs_check');
  assert.equal((await publishLocalPost({ ...p, test: true }, { managed, unavailable: () => false, token: async () => 'tok', request: async () => { throw new Error('通信してはいけない'); } })).status, 'blocked');
});

test('メールの確認ページ：署名つきリンクだけ開け、同じサイトからのボタン操作だけ受ける', async () => {
  const f = fixture();
  f.kv.set('review_approve_secret', 'secret');
  const { id } = await queuePost({ ...input, locationName: 'accounts/9/locations/333' }, f.deps);
  const p = f.kv.get(POST_PREFIX + id);
  const access = signPostAccess(p, 'shop@example.jp', 'secret');
  assert.ok(verifyPostAccess(access, 'secret'));
  assert.equal(verifyPostAccess(signEmailAccess({ id, reply: 'x' }, { channel: 'email', verified: true, storeId: '333', to: 'shop@example.jp' }, 'secret'), 'secret'), null);
  const call = async (method, body, origin = 'https://meo.cantik.co.jp', token = access) => {
    const res = { code: 200, headers: {}, out: '', status(n) { this.code = n; return this; }, setHeader(k, v) { this.headers[k] = v; }, send(s) { this.out = s; return this; }, end() { return this; } };
    await postConfirmationPage({ method, query: { access: token }, headers: { origin }, body }, res, f.deps);
    return res;
  };
  const view = await call('GET');
  assert.equal(view.code, 200);
  assert.ok(view.out.includes(p.mediaUrl) && view.out.includes(POST_NOTICE));
  assert.equal(f.published.length, 0);
  assert.equal((await call('POST', { confirm: 'yes', decision: 'ok' }, 'https://evil.example')).code, 403);
  assert.equal((await call('GET', null, undefined, access.slice(0, -2) + 'xx')).code, 403);
  const fix = await call('POST', { confirm: 'yes', decision: 'fix', fixText: '写真を店内のものに替えてください。' });
  assert.ok(fix.out.includes('受け付けました'));
  assert.equal(f.kv.get(POST_PREFIX + id).status, 'fix_requested');
  assert.equal(f.published.length, 0);
});

test('公開の確認がまだの投稿は、あとで読み返すだけで出し直さない', async () => {
  const f = fixture();
  const { id } = await queuePost(input, { ...f.deps });
  await decide(f, id, 'ok');
  const p = f.kv.get(POST_PREFIX + id);
  f.kv.set(POST_PREFIX + id, { ...p, status: 'needs_check' });
  let live = false;
  const verify = async () => live;
  await autoPublishPosts({ ...f.deps, verify });
  assert.equal(f.kv.get(POST_PREFIX + id).status, 'needs_check');
  live = true;
  const r = await autoPublishPosts({ ...f.deps, verify });
  assert.equal(r.verified.length, 1);
  assert.equal(f.kv.get(POST_PREFIX + id).status, 'published');
  assert.equal(f.published.length, 1);
});

test('3日の公開は毎日1回の定期処理に入っている', () => {
  const v = JSON.parse(fs.readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  assert.ok(v.crons.some(c => c.path === '/api/admin?action=cron-post-autopublish'));
});

// 2026-12-04 SEO記事を同じカードに載せる
const art = { title: '新橋の中華で接待なら。全品を小皿で出すコース', url: 'https://example.jp/kakunin/abc123/', coverUrl: 'https://example.jp/cover.jpg' };

test('記事の無い登録は版の計算が前と同じ（送り済みのカードを壊さない）', () => {
  const p = { id: 'a1b2c3d4e5', storeId: '111', locationName: 'l', week: 'w', summary: 's', mediaUrl: 'm', callToActionType: 'BOOK', callToActionUrl: 'u' };
  assert.equal(postRevision(p), postRevision({ ...p, article: null }));
  assert.notEqual(postRevision(p), postRevision({ ...p, article: art }));
});

test('記事つきの登録は横にめくる2枚のカード（1枚目に投稿・2枚目に記事の表紙）になり、承認で記事も出してよくなる', async () => {
  const f = fixture();
  const r = await queuePost({ ...input, article: { ...art, coverUrl: 'https://example.jp/cover.png' } }, f.deps);
  assert.equal(r.sent, 1);
  const c = f.sent[0][3];
  assert.equal(c.type, 'carousel');
  assert.equal(c.contents.length, 2);
  assert.equal(c.contents[1].hero.url, 'https://example.jp/cover.png');
  assert.match(JSON.stringify(c.contents[0]), /右のカード/);
  assert.equal(JSON.stringify(c.contents[0].footer), JSON.stringify(c.contents[1].footer));
  const bubble = JSON.stringify(c);
  assert.match(bubble, /ホームページの記事（まだ公開していません）/);
  assert.match(bubble, /example\.jp\/kakunin\/abc123/);
  assert.match(bubble, /Googleの投稿とホームページの記事の確認/);
  let inv = (await postInventory({ week: '2026w50' }, f.deps)).weeks['2026w50'][0];
  assert.equal(inv.article.title, art.title);
  assert.equal(inv.articlePublishable, false);
  await decide(f, r.id, 'ok');
  inv = (await postInventory({ week: '2026w50' }, f.deps)).weeks['2026w50'][0];
  assert.equal(inv.status, 'published');
  assert.equal(inv.articlePublishable, true);
});

test('直してほしい・出さないの記事は出してよくならない。3日で公開した記事は出してよい', async () => {
  for (const [decision, want] of [['fix', false], ['ng', false]]) {
    const f = fixture();
    const r = await queuePost({ ...input, article: art }, f.deps);
    await decide(f, r.id, decision);
    const inv = (await postInventory({ week: '2026w50' }, f.deps)).weeks['2026w50'][0];
    assert.equal(inv.articlePublishable, want, decision);
  }
  const f = fixture();
  await queuePost({ ...input, article: art }, f.deps);
  f.tick(73);
  await autoPublishPosts(f.deps);
  const inv = (await postInventory({ week: '2026w50' }, f.deps)).weeks['2026w50'][0];
  assert.equal(inv.articlePublishable, true);
});

test('記事のURLがhttpsでない・題が空なら登録しない', async () => {
  const f = fixture();
  await assert.rejects(queuePost({ ...input, article: { ...art, url: 'http://example.jp/' } }, f.deps), /https/);
  await assert.rejects(queuePost({ ...input, article: { ...art, title: ' ' } }, f.deps), /題/);
});

test('メールと確認ページにも記事が載る', () => {
  const p = { id: 'a1b2c3d4e5', store: '試験店', storeId: '333', summary: '本文', mediaUrl: 'https://x/y.jpg', callToActionType: 'BOOK', callToActionUrl: 'https://x/', article: art, status: 'pending' };
  const m = postEmail(p, 'https://meo.cantik.co.jp/x');
  assert.match(m.subject, /投稿と記事/);
  assert.match(m.text, /abc123/);
});

const artOnly = { locationName: 'accounts/9/locations/111', articleOnly: true, week: 'kiji20261208', slug: 'shiken', article: art };

test('記事だけのカード：投稿文と画像なしで登録でき、カードとメールにGoogleの投稿が出ない', async () => {
  const f = fixture();
  const r = await queuePost(artOnly, f.deps);
  assert.equal(r.sent, 1);
  const bubble = JSON.stringify(f.sent[0][3]);
  assert.match(bubble, /ホームページの記事の確認をお願いします/);
  assert.match(bubble, /Googleの投稿はありません/);
  assert.doesNotMatch(bubble, /投稿する文/);
  const p = await f.deps.get(POST_PREFIX + r.id);
  assert.equal(p.kind, 'article');
  const mail = postEmail(p, postPageUrl('x'));
  assert.match(mail.subject, /ホームページの記事の確認/);
  assert.doesNotMatch(mail.text, /投稿する文/);
  await assert.rejects(() => queuePost({ ...artOnly, article: null }, fixture().deps), /記事だけのカードには記事/);
});

test('記事だけのカード：承認でGoogleに出さずに記事を出してよくなる。3日でも同じ', async () => {
  const f = fixture();
  const r = await queuePost(artOnly, f.deps);
  await decide(f, r.id, 'ok');
  let inv = (await postInventory({ week: 'kiji20261208' }, f.deps)).weeks.kiji20261208[0];
  assert.equal(inv.articleOnly, true);
  assert.equal(inv.articlePublishable, true);
  assert.equal(f.published.length, 0);
  const g = fixture();
  await queuePost(artOnly, g.deps);
  g.tick(73);
  await autoPublishPosts(g.deps);
  inv = (await postInventory({ week: 'kiji20261208' }, g.deps)).weeks.kiji20261208[0];
  assert.equal(inv.articlePublishable, true);
  assert.equal(g.published.length, 0);
});

test('記事の題の評価の星（★☆）は通し、絵文字は止める', async () => {
  const { normalizeArticle } = await import('../lib/post-confirmation.js');
  assert.equal(normalizeArticle({ title: '口コミはGoogle★4.8とホットペッパー☆4.76', url: 'https://x/k/' }).title, '口コミはGoogle★4.8とホットペッパー☆4.76');
  assert.throws(() => normalizeArticle({ title: '耳かき\u{1F442}', url: 'https://x/k/' }), /絵文字/);
  assert.throws(() => normalizeArticle({ title: '晴れ☀', url: 'https://x/k/' }), /絵文字/);
});

test('承認待ちの中身は replace を付けたときだけ入れ替えて送り直し、承認済みは入れ替えない', async () => {
  const f = fixture();
  const a = await queuePost(input, f.deps);
  const fixed = { ...input, summary: input.summary + '直した文です。', replace: true };
  const b = await queuePost(fixed, f.deps);
  assert.equal(b.id, a.id);
  assert.equal(b.sent, 1);
  assert.equal(f.sent.length, 2);
  const p = f.kv.get(POST_PREFIX + a.id);
  assert.equal(p.summary, fixed.summary);
  assert.equal(p.status, 'pending');
  assert.equal(p.history.length, 1);
  f.kv.set(POST_PREFIX + a.id, { ...p, status: 'published' });
  const c = await queuePost({ ...fixed, summary: fixed.summary + 'もう一度。' }, f.deps);
  assert.equal(c.duplicate, true);
  assert.equal(f.sent.length, 2);
});

// 2026-12-15 火曜の公開と確認不要の店（社長「投稿は全て火曜に統一して」）
import { postAutoPublishable as _pap, publishDayOf as _day } from '../lib/post-confirmation.js';
test('週の火曜10時（日本時間）を求める', () => {
  assert.equal(new Date(_day('wk20261221')).toISOString(), '2026-12-22T01:00:00.000Z');
  assert.equal(new Date(_day('wk20261222')).toISOString(), '2026-12-22T01:00:00.000Z');
  assert.ok(Number.isNaN(_day('wkunknown')));
});
// 2026-12-16 社長「水曜9時に確認、土曜公開」
test('水曜9時に届いたカードは3日後の土曜9時まで出さない', () => {
  const p = { status: 'pending', week: 'wk20261221', storeId: '1', notifiedAt: '2026-12-23T00:00:00Z', createdAt: '2026-12-21T04:00:00Z' };
  assert.equal(_pap(p, Date.parse('2026-12-24T01:00:00Z')), '3日たっていない');
  assert.equal(_pap(p, Date.parse('2026-12-25T23:59:00Z')), '3日たっていない');
  assert.equal(_pap(p, Date.parse('2026-12-26T00:00:00Z')), '');
});
test('確認不要の店は通知が無くても火曜に出す。ほかの店は出さない', () => {
  const p = { status: 'pending', week: 'wk20261221', storeId: '3223298429696960149', notifiedAt: null, createdAt: '2026-12-21T04:00:00Z' };
  assert.equal(_pap(p, Date.parse('2026-12-22T01:00:00Z')), '');
  assert.equal(_pap({ ...p, storeId: '1' }, Date.parse('2026-12-22T01:00:00Z')), '店への通知が届いた記録が無い');
});

test('確認不要の店は通知先なしで登録でき、火曜10時に公開される。ほかの通知先なしの店は登録しない', async () => {
  const f = fixture({ now: Date.parse('2026-12-21T04:00:00Z') });
  f.deps.managed = [...managed, { locationName: 'accounts/9/locations/3223298429696960149', title: '確認不要の店' }];
  const q = await queuePost({ ...input, locationName: 'accounts/9/locations/3223298429696960149', week: 'wk20261221' }, f.deps);
  assert.equal(q.skipped, undefined);
  assert.equal(f.sent.length, 0);
  const n = await queuePost({ ...input, locationName: 'accounts/9/locations/555', week: 'wk20261221' }, f.deps);
  assert.match(n.skipped, /通知先/);
  await autoPublishPosts({ ...f.deps, now: () => Date.parse('2026-12-22T00:30:00Z') });
  assert.equal(f.published.length, 0);
  await autoPublishPosts({ ...f.deps, now: () => Date.parse('2026-12-22T01:00:00Z') });
  assert.equal(f.published.length, 1);
});


// 2026-12-16 社長「先方には連絡しなくていい」
test('silent を付けた差し替えは店へ送らず、届いた時刻も変えない', async () => {
  const f = fixture();
  const a = await queuePost(input, f.deps);
  const before = f.kv.get(POST_PREFIX + a.id);
  const b = await queuePost({ ...input, summary: input.summary + '直した文です。', replace: true, silent: true }, f.deps);
  assert.equal(b.replaced, true);
  assert.equal(b.sent, 0);
  assert.equal(f.sent.length, 1);
  const p = f.kv.get(POST_PREFIX + a.id);
  assert.equal(p.summary, input.summary + '直した文です。');
  assert.equal(p.notifiedAt, before.notifiedAt);
  assert.equal(p.status, 'pending');
  assert.equal(p.history.at(-1).silent, true);
});

test('受け付け後にGoogleが却下した投稿は「投稿失敗」にして、公開済みに数えない（2026-12-17 健美苑）', async () => {
  for (const [ret, want] of [['rejected', 'failed'], [true, 'published'], [false, 'needs_check']]) {
    const f = fixture();
    const key = POST_PREFIX + 'r1';
    f.kv.set(key, { id: 'r1', store: '試験店111', storeId: '111', week: '2026w50', status: 'needs_check', postName: 'accounts/9/locations/111/localPosts/9', summary: 'x' });
    const r = await autoPublishPosts({ ...f.deps, verify: async () => ret });
    assert.equal(f.kv.get(key).status, want);
    if (want === 'failed') { assert.ok(f.kv.get(key).rejectedAt); assert.equal(r.failed.length, 1); assert.equal(r.verified.length, 0); }
    assert.equal(f.published.length, 0);
  }
});

test('却下された同じ本文がGoogleにあっても、二重投稿とみなさず出し直せる（2026-12-17 健美苑）', async () => {
  const p = { id: 'k1', store: '試験店111', storeId: '111', locationName: 'accounts/9/locations/111', summary: '同じ本文です。', mediaUrl: 'https://cantik.co.jp/a.jpg', callToActionType: 'BOOK', callToActionUrl: 'https://example.jp/' };
  const calls = [];
  const request = async (url, o = {}) => { calls.push([o.method || 'GET', url]);
    if (url.endsWith('pageSize=100')) return { ok: true, json: async () => ({ localPosts: [{ name: 'old', state: 'REJECTED', summary: '同じ本文です。' }] }) };
    if (o.method === 'POST') return { ok: true, status: 200, json: async () => ({ name: 'new' }) };
    return { ok: true, json: async () => ({ summary: '同じ本文です。', state: 'LIVE' }) }; };
  const r = await publishLocalPost(p, { request, managed, token: async () => 't', unavailable: () => false });
  assert.equal(r.status, 'published');
  assert.ok(calls.some(c => c[0] === 'POST'));
});

test('「投稿処理中」のまま10分を過ぎた記録は読み直す。Googleにあれば出し直さず確認待ちにする（2026-12-17 明洞）', async () => {
  const f = fixture();
  const key = POST_PREFIX + 's1', key2 = POST_PREFIX + 's2';
  const base = { store: '試験店111', storeId: '111', week: '2026w50', summary: 'x', test: false };
  f.kv.set(key, { ...base, id: 's1', status: 'publishing', approvedAt: new Date(T0 - 30 * 60000).toISOString() });
  f.kv.set(key2, { ...base, id: 's2', status: 'publishing', approvedAt: new Date(T0 - 2 * 60000).toISOString() });
  const r = await autoPublishPosts({ ...f.deps, now: () => T0, publish: async () => ({ status: 'skipped_duplicate', postName: 'accounts/9/locations/111/localPosts/7', text: '二重' }) });
  assert.equal(f.kv.get(key).status, 'needs_check');
  assert.equal(f.kv.get(key).postName, 'accounts/9/locations/111/localPosts/7');
  assert.equal(f.kv.get(key2).status, 'publishing');  // 10分たっていない物は動いている途中かもしれないので触らない
  assert.deepEqual(r.recovered, [['試験店111', 'needs_check']]);
});

test('実時間の上限を過ぎたら新しく出さずに残りを次の回へ回す（2026-12-17 明洞）', async () => {
  const f = fixture();
  for (const id of ['t1', 't2', 't3']) f.kv.set(POST_PREFIX + id, { id, store: '試験店111', storeId: '111', week: '2026w50', status: 'pending', notifiedAt: new Date(T0 - 100 * H).toISOString(), summary: 'x' });
  let t = 0;
  const r = await autoPublishPosts({ ...f.deps, now: () => T0, clock: () => t, budgetMs: 1000, publish: async () => { t += 800; return { status: 'published', postName: 'n', text: 'ok' }; } });
  assert.equal(r.published.length, 2);
  assert.match(r.deferred, /次の回/);
  assert.equal([...f.kv.values()].filter(v => v?.status === 'pending').length, 1);
});
