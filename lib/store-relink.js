// 2026-12-22 Googleの登録が2つある店のつなぎ先を、確認済みのほうへ移す（社長「切り替えて」・宮古島YRCレンタカー）。
//   未確認のほうの番号につないでいたため、口コミ22件が0件と返り、数字は権限エラー（403）になっていた。
//   移せるのは下の組だけ。旧い番号の設定は消さずに残し、書き換える一覧は先に控えを取る。
export const RELINK = {
  '14035106680006680699': { to: '1403240885809040119', title: '宮古島YRCレンタカー', account: 'accounts/116728810088722937601' },
};
export const backupKey = from => 'relink_backup_' + from;
const text = v => typeof v === 'string' ? v : JSON.stringify(v ?? null);
const swap = (v, from, to) => typeof v === 'string' ? v.replaceAll(from, to) : JSON.parse(JSON.stringify(v).replaceAll(from, to));

export async function relinkStore({ from, globals = [], dryRun = true, undo = false }, kv) {
  const rule = RELINK[String(from || '')];
  if (!rule) return { error: '移せる店ではありません' };
  if (undo) {
    const saved = await kv.get(backupKey(from));
    if (!saved) return { error: '控えがありません' };
    if (!dryRun) for (const [k, v] of Object.entries(saved.globals)) await kv.set(k, v);
    return { dryRun, restored: Object.keys(saved.globals) };
  }
  const { to, title, account } = rule, all = await kv.scan('*');
  const out = { dryRun, copy: [], exists: [], skipped: [], mentions: [], changed: [] };
  // 店ごとの設定：新しい番号の名前で写す。すでにある物は上書きしない。Googleの鍵は写さない。
  const own = all.filter(k => k.includes(from) && k !== backupKey(from));
  for (const k of own) {
    const nk = k.replaceAll(from, to);
    if (/^gbp_tokens_/.test(k)) out.skipped.push(k);
    else if (all.includes(nk)) out.exists.push(nk);
    else out.copy.push(nk);
  }
  // 全店の一覧：番号が書いてある物を数える。書き換えるのは指定された物だけ。
  const rest = all.filter(k => !k.includes(from) && !/^(gbp_tokens_|relink_backup_)/.test(k) && !/token|secret|session/i.test(k));
  const values = new Map();
  for (let i = 0; i < rest.length; i += 200) {
    await Promise.all(Array.from({ length: 10 }, (_, n) => rest.slice(i + n * 20, i + n * 20 + 20)).filter(b => b.length).map(async b => {
      let got;
      try { got = await kv.many(b); } catch { got = await Promise.all(b.map(k => kv.get(k))); }
      b.forEach((k, j) => { if (text(got[j]).includes(from)) values.set(k, got[j]); });
    }));
  }
  for (const [k, v] of values) out.mentions.push([k, v?.status || '', text(v).split(from).length - 1]);
  const bad = globals.filter(k => !values.has(k));
  if (bad.length) return { ...out, error: '番号が書かれていない一覧が指定されました', bad };
  if (!dryRun && !globals.includes('managed_locations')) return { ...out, error: '管理中の店の一覧の指定がありません' };
  if (dryRun) return out;
  // 控えは最初の1回だけ取る（やり直しの時に、書き換えた後の値で上書きしない）
  const saved = await kv.get(backupKey(from)) || { at: new Date().toISOString(), globals: {} };
  for (const k of globals) if (!(k in saved.globals)) saved.globals[k] = values.get(k);
  await kv.set(backupKey(from), saved);
  for (const nk of out.copy) await kv.set(nk, swap(await kv.get(nk.replaceAll(to, from)), from, to));
  for (const k of [...globals].sort((a, b) => (a === 'managed_locations') - (b === 'managed_locations'))) {
    let next = swap(values.get(k), from, to);
    if (k === 'managed_locations') next = next.map(m => String(m.locId || m.locationName || '').endsWith(to)
      ? { ...m, locId: 'locations/' + to, locationName: account + '/locations/' + to, title, relinkedFrom: from } : m);
    if (!await kv.compareSet(k, values.get(k), next)) return { ...out, error: '途中で値が変わったため止めました', at: k };
    out.changed.push(k);
  }
  return out;
}
