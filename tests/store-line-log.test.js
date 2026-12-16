import test from 'node:test';
import assert from 'node:assert/strict';
import { logStoreEvents, readStoreLog, LOG_PREFIX } from '../lib/store-line-log.js';

const mem = () => { const m = new Map(); return { get: async k => m.get(k), set: async (k, v) => { m.set(k, v); }, m }; };

test('店の発言とボタンを日ごとに残し、同じイベントは二重に残さない', async () => {
  const kv = mem();
  const ev = [
    { type: 'message', webhookEventId: 'a1', timestamp: Date.parse('2026-12-16T03:42:57Z'), source: { type: 'group', groupId: 'C1', userId: 'U1' }, message: { type: 'text', id: 'm1', text: '足ツボのメニューは廃止しました。' } },
    { type: 'postback', webhookEventId: 'a2', timestamp: Date.parse('2026-12-16T03:41:00Z'), source: { type: 'group', groupId: 'C1', userId: 'U1' }, postback: { data: 'pc=fix&id=abc' } },
    { type: 'join', webhookEventId: 'a3', source: { type: 'group', groupId: 'C1' } },
  ];
  assert.equal(await logStoreEvents(ev, kv), 2);
  await logStoreEvents(ev, kv);
  const day = kv.m.get(LOG_PREFIX + '20261216');
  assert.equal(day.length, 2);
  assert.equal(day[0].text, '足ツボのメニューは廃止しました。');
  await kv.set('review_confirmation_routes', { routes: [{ storeId: 'S1', channel: 'line', to: 'C1' }, { storeId: 'S2', channel: 'email', to: 'x@example.com' }] });
  const r = await readStoreLog('20261201', kv);
  assert.deepEqual(r.groups, [{ storeId: 'S1', groupId: 'C1' }]);
  assert.equal(r.days['20261216'].length, 2);
});
