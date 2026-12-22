import test from 'node:test';
import assert from 'node:assert/strict';
import { relinkStore, backupKey } from '../lib/store-relink.js';
import { isConfirmExempt } from '../lib/confirm-exempt.js';
const F = '14035106680006680699', T = '1403240885809040119';
const make = () => {
  const d = new Map(Object.entries({
    managed_locations: [{ locId: 'locations/' + F, locationName: 'locations/' + F, title: 'YRCレンタカー', company: 'YRC' }, { locId: 'locations/9', locationName: 'accounts/1/locations/9', title: '別の店' }],
    store_company: { [F]: 'YRC', 9: '別' }, ['settings_locations_' + F]: { id: F, a: 1 }, ['knowledge_locations_' + F]: { a: 1 }, ['knowledge_locations_' + T]: { a: 2 },
    ['gbp_tokens_locations_' + F]: { x: 1 }, review_approve_secret: F, rv_pending_1: { status: 'sent', locationName: 'locations/' + F }, other: { a: 1 } }));
  const c = v => v === undefined ? null : structuredClone(v);
  return { d, get: async k => c(d.get(k)), set: async (k, v) => { d.set(k, c(v)); }, scan: async () => [...d.keys()], many: async ks => ks.map(k => c(d.get(k))),
    compareSet: async (k, e, n) => { if (JSON.stringify(d.get(k)) !== JSON.stringify(e)) return false; d.set(k, c(n)); return true; } };
};
test('つなぎ先の移し替え：試しでは何も書かず、番号が書かれた物だけを挙げる', async () => {
  const kv = make(), before = JSON.stringify([...kv.d]);
  const r = await relinkStore({ from: F }, kv);
  assert.deepEqual(r.copy, ['settings_locations_' + T]); assert.deepEqual(r.exists, ['knowledge_locations_' + T]); assert.deepEqual(r.skipped, ['gbp_tokens_locations_' + F]);
  assert.deepEqual(r.mentions.map(x => x[0]), ['managed_locations', 'store_company', 'rv_pending_1']);
  assert.equal(JSON.stringify([...kv.d]), before);
});
test('つなぎ先の移し替え：確認済みの登録へ替え、ほかの店と旧い設定と済んだ記録は変えない', async () => {
  const kv = make(), r = await relinkStore({ from: F, dryRun: false, globals: ['managed_locations', 'store_company'] }, kv);
  assert.deepEqual(r.changed, ['store_company', 'managed_locations']);
  const m = kv.d.get('managed_locations');
  assert.equal(m.length, 2); assert.equal(m[0].locationName, 'accounts/116728810088722937601/locations/' + T); assert.equal(m[0].title, '宮古島YRCレンタカー'); assert.equal(m[0].company, 'YRC'); assert.equal(m[1].title, '別の店');
  assert.deepEqual(kv.d.get('settings_locations_' + T), { id: T, a: 1 }); assert.deepEqual(kv.d.get('knowledge_locations_' + T), { a: 2 }); assert.deepEqual(kv.d.get('settings_locations_' + F), { id: F, a: 1 });
  assert.equal(kv.d.get('rv_pending_1').locationName, 'locations/' + F); assert.ok(!kv.d.has('gbp_tokens_locations_' + T));
  await relinkStore({ from: F, undo: true, dryRun: false }, kv);
  assert.equal(kv.d.get('managed_locations')[0].locationName, 'locations/' + F); assert.ok(kv.d.has(backupKey(F)));
});
test('つなぎ先の移し替え：決めた店のほかは受け付けない。確認を送らない扱いは新しい番号でも続く', async () => {
  const kv = make();
  assert.ok((await relinkStore({ from: '9', dryRun: false }, kv)).error);
  assert.ok((await relinkStore({ from: F, dryRun: false, globals: ['store_company'] }, kv)).error);
  assert.ok((await relinkStore({ from: F, dryRun: false, globals: ['managed_locations', 'other'] }, kv)).error);
  assert.ok(isConfirmExempt('accounts/1/locations/' + T)); assert.ok(isConfirmExempt('locations/' + F));
});
