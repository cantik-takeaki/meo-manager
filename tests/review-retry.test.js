import test from 'node:test';
import assert from 'node:assert/strict';
import { autoPublishStale, approvedUnsent, MAX_READ_RETRY } from '../lib/review-autopublish.js';
import { readLiveReview } from '../lib/review-confirmation-publish.js';
import { replyProblems, validateReply } from '../lib/review-routing.js';

const base = { id: 'a1', status: 'failed', by: 'U1', resultText: 'Googleの口コミを取得できないため送信しませんでした。', reviewId: 'r1', locationName: 'accounts/1/locations/2', reply: 'ご来店ありがとうございます。', star: 5, review: '良い', store: '店' };
const store = init => { const kv = new Map(Object.entries(init)); return { kv, kvGet: async k => kv.get(k) ?? null, kvSet: async (k, v) => { kv.set(k, v); }, kvScanKeys: async () => [...kv.keys()].filter(k => k.startsWith('rv_pending_')) }; };
const res = (status, body) => ({ ok: status === 200, status, json: async () => body });

test('承認済みで読めなかった物だけ送り直す', () => {
  assert.equal(approvedUnsent(base), true);
  assert.equal(approvedUnsent({ ...base, by: '' }), false);
  assert.equal(approvedUnsent({ ...base, status: 'needs_check' }), false);
  assert.equal(approvedUnsent({ ...base, resultText: '別の失敗' }), false);
  assert.equal(approvedUnsent({ ...base, readRetries: MAX_READ_RETRY }), false);
  assert.equal(approvedUnsent({ ...base, locationName: 'accounts/1/locations/3635533343268879986' }), false);
});
test('送り直して1度だけ公開し、承認待ちには触らない', async () => {
  const s = store({ rv_pending_a1: base, rv_pending_b1: { ...base, id: 'b1', status: 'pending' } });
  let n = 0; const publish = async () => { n++; return { status: 'sent', text: 'ok' }; };
  await autoPublishStale({ ...s, publish, prefix: 'rv_pending_', retryOnly: true });
  await autoPublishStale({ ...s, publish, prefix: 'rv_pending_', retryOnly: true });
  assert.equal(n, 1);
  assert.equal(s.kv.get('rv_pending_a1').status, 'sent');
  assert.equal(s.kv.get('rv_pending_b1').status, 'pending');
});
test('点検だけでは送らず、止まっている件を出す', async () => {
  const s = store({ rv_pending_a1: base });
  const r = await autoPublishStale({ ...s, publish: async () => assert.fail(), prefix: 'rv_pending_', dryRun: true });
  assert.equal(r.stuck.length, 1); assert.equal(s.kv.get('rv_pending_a1').status, 'failed');
});
test('2回続けて読めなければ社内へ1度だけ知らせる', async () => {
  const s = store({ rv_pending_a1: base }); const sent = [];
  const publish = async () => ({ status: 'failed', readFail: '1件読み HTTP 404', text: 'x' });
  for (let i = 0; i < 4; i++) await autoPublishStale({ ...s, publish, prefix: 'rv_pending_', retryOnly: true, notify: async t => sent.push(t) });
  assert.equal(sent.length, 1); assert.equal(s.kv.get('rv_pending_a1').readRetries, 4);
});
test('1件読みが404でも一覧から見つける・応答番号を残す', async () => {
  const request = async u => /pageSize/.test(u) ? res(200, { reviews: [{ reviewId: 'r1', comment: 'c' }] }) : res(404);
  const r = await readLiveReview('accounts/1/locations/2', 'r1', ['t1', 't2'], { request, wait: async () => {} });
  assert.equal(r.live.comment, 'c'); assert.match(r.why.join(), /HTTP 404/);
});
test('最初の鍵がだめなら別の鍵で読む', async () => {
  const request = async (u, o) => o.headers.Authorization === 'Bearer t2' ? res(200, { reviewId: 'r1' }) : res(403);
  const r = await readLiveReview('accounts/1/locations/2', 'r1', ['t1', 't2'], { request, wait: async () => {} });
  assert.equal(r.token, 't2');
});
test('どこからも読めなければ公開に進まない', async () => {
  const r = await readLiveReview('accounts/1/locations/2', 'r1', ['t1'], { request: async () => res(500), wait: async () => {} });
  assert.equal(r.live, undefined); assert.match(r.why.join(), /HTTP 500/);
});
test('不採用の理由を言葉で返す', () => {
  const rv = { comment: 'あかすり100分をお願いしました。' };
  assert.match(replyProblems(rv, 'あかすり100分でスベスベになったと伺い励みになります。', []).join(), /数字/);
  assert.equal(validateReply(rv, '', []), false);
});

test('自動公開の入口で使う部品がすべて読み込まれている（2026-12-22 読み込み漏れで500）', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../api/admin.js', import.meta.url), 'utf8');
  const i = src.indexOf("action === 'cron-review-autopublish') {");
  assert.ok(i > 0);
  const block = src.slice(i, src.indexOf('return res.json(out);', i));
  for (const name of ['autoPublishStale', 'publishConfirmedReview', 'kvScanKeys', 'notifyStaffText']) assert.match(block, new RegExp(`const \\{ ${name} \\} = await import`), name);
});

test('時間の数字を写した返信案から数字だけを外す（2026-12-22 明洞）', async () => {
  const { humanize } = await import('../lib/review-routing.js');
  for (const [a, b] of [['100分のあかすりを気に入っていただけて励みになります。', 'あかすりを気に入っていただけて励みになります。'],
    ['あかすり100分を気に入っていただけて励みになります。', 'あかすりを気に入っていただけて励みになります。'],
    ['先日は１００分コースのあかすりを受けていただき励みになります。', '先日はあかすりを受けていただき励みになります。'],
    ['あかすり100分のご感想が励みになります。', 'あかすりのご感想が励みになります。'],
    ['スタッフの対応を喜んでいただけて励みになります。', 'スタッフの対応を喜んでいただけて励みになります。']]) assert.equal(humanize(a), b);
});
