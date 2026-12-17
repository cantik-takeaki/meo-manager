import test from 'node:test';
import assert from 'node:assert/strict';
import { autoPublishable, autoPublishStale } from '../lib/review-autopublish.js';

const H = 3600 * 1000, now = Date.parse('2026-12-10T00:00:00Z');
const base = { id: 'a1', status: 'pending', reviewId: 'r1', locationName: 'accounts/1/locations/2', reply: 'ご来店ありがとうございます。', star: 5, review: 'とても丁寧でした。', store: '店', createdAt: new Date(now - 73 * H).toISOString() };
const ok = { now, alerted: new Set(['r1']), latestId: 'a1' };

test('3日たった星5の承認待ちは公開してよい', () => assert.equal(autoPublishable(base, ok), ''));
test('3日たっていなければ公開しない', () => assert.equal(autoPublishable({ ...base, createdAt: new Date(now - 71 * H).toISOString() }, ok), '3日たっていない'));
test('店へ届いた記録が無ければ公開しない', () => assert.match(autoPublishable(base, { ...ok, alerted: new Set() }), /通知/));
test('星3以下も3日で公開する（2026-12-16）', () => assert.equal(autoPublishable({ ...base, star: 1 }, ok), ''));
test('禅の口コミは出さない', () => assert.match(autoPublishable({ ...base, locationName: 'accounts/1/locations/3635533343268879986' }, ok), /禅/));
test('苦情でも3日で公開する（2026-12-16）', () => assert.equal(autoPublishable({ ...base, review: '対応が悪く二度と行きません。最悪でした。' }, ok), ''));
test('最新でない案は公開しない', () => assert.match(autoPublishable(base, { ...ok, latestId: 'b2' }), /最新/));
test('承認済み・試験カードは公開しない', () => {
  assert.equal(autoPublishable({ ...base, status: 'sent' }, ok), '承認待ちではない');
  assert.equal(autoPublishable({ ...base, controlTest: true }, ok), '承認待ちではない');
});

function store(init) {
  const kv = new Map(Object.entries(init));
  return { kv, kvGet: async k => kv.get(k) ?? null, kvSet: async (k, v) => { kv.set(k, v); }, kvScanKeys: async () => [...kv.keys()].filter(k => k.startsWith('rv_pending_')) };
}

test('公開した記録を残し、二度目は送らない', async () => {
  const s = store({ rv_pending_a1: base, review_line_alerted: ['r1'], rv_latest_r1: 'a1' });
  let calls = 0;
  const publish = async () => { calls++; return { status: 'sent', text: 'ok' }; };
  const r1 = await autoPublishStale({ ...s, publish, prefix: 'rv_pending_', now });
  assert.equal(r1.published.length, 1);
  assert.equal(s.kv.get('rv_pending_a1').status, 'sent');
  assert.equal(s.kv.get('rv_pending_a1').by, 'auto-3days');
  await autoPublishStale({ ...s, publish, prefix: 'rv_pending_', now });
  assert.equal(calls, 1);
});

test('点検だけのときは送らない', async () => {
  const s = store({ rv_pending_a1: base, review_line_alerted: ['r1'], rv_latest_r1: 'a1' });
  let calls = 0;
  const r = await autoPublishStale({ ...s, publish: async () => { calls++; return { status: 'sent' }; }, prefix: 'rv_pending_', now, dryRun: true });
  assert.equal(calls, 0);
  assert.equal(r.due.length, 1);
  assert.equal(s.kv.get('rv_pending_a1').status, 'pending');
});

test('送信の失敗は記録して再送しない', async () => {
  const s = store({ rv_pending_a1: base, review_line_alerted: ['r1'], rv_latest_r1: 'a1' });
  const r = await autoPublishStale({ ...s, publish: async () => { throw new Error('通信'); }, prefix: 'rv_pending_', now });
  assert.equal(r.failed.length, 1);
  assert.equal(s.kv.get('rv_pending_a1').status, 'needs_check');
});

test('確認不要の店は通知の記録が無くても3日で公開してよい', () => {
  const p = { ...base, locationName: 'accounts/1/locations/2685172327706939152' };
  assert.equal(autoPublishable(p, { ...ok, alerted: new Set() }), '');
});

// 2026-12-17 社長「一旦現状で…投稿してしまって 先方に連絡はしないでいい」。管理用の force だけ通知と待ちを飛ばす
test('force は通知が無く3日たっていなくても公開してよい', () => assert.equal(autoPublishable({ ...base, createdAt: new Date(now - 1 * H).toISOString() }, { ...ok, alerted: new Set(), force: true }), ''));
test('force でも禅は出さない', () => assert.equal(autoPublishable({ ...base, locationName: 'accounts/1/locations/3635533343268879986' }, { ...ok, force: true }), '禅はまだ返さない'));
test('force でも最新でない返信案は出さない', () => assert.equal(autoPublishable(base, { ...ok, latestId: 'zz', force: true }), '最新の返信案ではない'));
test('契約終了の店（羊大厨）は force でも出さない', () => assert.equal(autoPublishable({ ...base, locationName: 'accounts/1/locations/14984985453847878910' }, { ...ok, force: true }), '契約終了か運用停止中の店'));
test('運用停止中の店は出さない', () => assert.equal(autoPublishable(base, { ...ok, paused: [{ lid: '2' }] }), '契約終了か運用停止中の店'));
