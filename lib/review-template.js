// 社長確定の口コミ返信の型（2026-11-30・2026-12-07に5か所を改訂）で返信を組み立て、出す前に検査する。
// 形＝業種のお礼／空行／一言（1〜2行）／空行／締め2行／空行／-署名-。本文の無い口コミは お礼／一言と締め1行／-署名-
// 一言だけをAIが書き、それ以外は型で決める。どの店・どの口コミでも並びが崩れない。
import crypto from 'node:crypto';
import T from './review-template-data.js';
import { varietyNg, freshEndings } from './review-variety.js';
import { findUnsupported } from '../api/_review_safety.js';

const norm = s => String(s || '').normalize('NFC').replace(/[\s　]/g, '');

export function storeTemplate(locationId = '', storeName = '') {
  const id = String(locationId || '').match(/(\d{6,})/)?.[1] || '';
  let st = id && T.stores[id];
  if (!st) {
    const n = norm(storeName);
    st = Object.values(T.stores).find(s => n && (n.includes(norm(s.name)) || n.includes(norm(s.signature))));
  }
  const industry = T.industries[st?.industry] || T.industries['飲食'];
  return { industryName: st?.industry || '飲食', industry, signature: st?.signature || String(storeName || '').trim(), firstClosing: st?.firstClosing || '' };
}

function pick(list, seed) {
  const h = crypto.createHash('sha256').update(String(seed || '')).digest();
  return list[h[0] % list.length];
}

// AIが書いた本文から一言だけを取り出す。お礼・締め・署名は型で付けるので落とす。
export function extractLine(content, complaint = false) {
  const body = String(content || '').normalize('NFC')
    .replace(/\n-[^\n]+-\s*$/u, '')
    .split(/(?<=[。！？!?])|\n/u).map(s => s.trim()).filter(Boolean)
    .filter(s => !/^(?:この度は|いつも)?(?:ご来店|ご来院|ご利用|ご依頼|ご評価|ご投稿)(?:いただき|くださり)[、,]?(?:誠に)?ありがとうございま/u.test(s))
    .filter(s => !/^(?:この度は)?(?:誠に)?ありがとうございました。?$/u.test(s))
    .filter(s => !/(?:お待ちしております|お越しください|ご来院ください|ご相談ください|よろしくお願いいたします)。?$/u.test(s))
    // 挨拶だけの文（「温かいご評価をありがとうございます」等）は一言にしない
    .filter(s => !/^(?:温かい|うれしい|嬉しい|素敵な)?(?:ご評価|評価|お言葉|ご感想|口コミ|ご投稿)[^。]{0,8}(?:を|に)?(?:いただき|お寄せいただき)?(?:誠に)?ありがとうございま/u.test(s))
    .map(s => s.replace(/(いただき|くださり|いただけて)[、,][ \t]*(?=(?:嬉しく|うれしく|嬉しい|うれしい|ありがとう|感謝|光栄|励み|心強))/gu, '$1'));
  return body.slice(0, complaint ? 2 : 1).map(s => s.replace(/[!！]+/g, '。').replace(/。+$/u, '') + '。');
}

// 2026-12-07 社長承認「口コミ返信は5か所とも変えて」：
// ①本文のある星4〜5は一言を2行まで（1行目で口コミの言葉を拾い、2行目で店の受け止め）
// ②本文の無い口コミは「お礼／一言と締め1行／署名」の短い形 ③星3は率直なご感想へのお礼で始める
// ④口コミに次の予定があれば締めをそれに合わせる ⑤要望の混ざる星4は良かった点が先、要望は短く受け止める（2行目）
export function thanksLine(industry, star = 5) {
  const base = industry['お礼'];
  return Number(star) === 3 ? base.replace(/いただきありがとうございます。$/u, 'いただき率直なご感想をありがとうございます。') : base;
}
// 口コミに合わせた締め（例「次はエビチリ定食でお待ちしております。」）。型の締めと同じ結びで終わる短い1文だけ認める。
// 2026-12-15 社長「俺が設定している文章で同じような返信にならないように、人間が会話しているように」：
// お礼は社長の型の言葉のまま、書き出しだけを3通りから選ぶ。直近の返信と同じ書き出しは避ける。
export function thanksVariants(industry, star = 5) {
  const base = thanksLine(industry, star);
  return [...new Set([base, base.replace(/^この度は/u, ''), base.replace(/^この度は/u, '先日は')])];
}
const headOf = s => String(s || '').split('\n\n')[0];
function pickFresh(list, seed, used) {
  const fresh = list.filter(x => !used.includes(x));
  return pick(fresh.length ? fresh : list, seed);
}
export function customClosing(text, industry, review = '') {
  const c = String(text || '').normalize('NFC').trim().replace(/[!！]+/g, '。');
  if (!c || c.length > 36 || /[、,\n]/.test(c) || !/。$/u.test(c)) return '';
  if ((c.match(/。/g) || []).length > 1) return '';
  // 2026-12-10「次は今後とも何卒よろしくお願いいたしますでお待ちしております。」を出した。挨拶・お礼の語が入ったら使わない。
  if (/よろしく|お願い|ありがと|今後|引き続き|いたします/u.test(c)) return '';
  const item = (c.match(/^次は(.+?)で/u) || [])[1];
  if (item && review && !String(review).normalize('NFC').includes(item)) return '';
  // 2026-12-16「また行きますもお待ちしております。」を出した。〇〇は物や時期の名前だけ。動詞・「また」で始まる言葉・口コミに無い語は使わない。
  const mo = (c.match(/^(.+?)もお待ちしております。$/u) || [])[1];
  const name = item || mo;
  if (name && (/(ます|です|ません|たい|ました|でした|した|れる|ける|る|た|ね|よ)$/u.test(name) || /^(また|ぜひ|是非|次回|今度)/u.test(name))) return '';
  if (mo && review && !String(review).normalize('NFC').includes(mo)) return '';
  const tails = (industry['締め'] || []).map(x => x.slice(-8));
  return tails.some(t => c.endsWith(t)) || /お待ちしております。$/u.test(c) ? c : '';
}
export function buildReply(content, { locationId = '', storeName = '', reviewId = '', complaint = false, star = 5, hasBody = true, closing = '', maxLines = 1, review = '', past = [] } = {}) {
  const t = storeTemplate(locationId, storeName);
  if (!t.signature) return '';
  // 2026-12-22 社長「本文ないのに対して意見とかなんで言ってるん」：本文の無い口コミは星3でもふつうのお礼にし、「ご感想」「ご意見」と書かない。
  const thanksStar = hasBody ? star : 5;
  let lines = extractLine(content, complaint || maxLines >= 2);
  if (!complaint && maxLines < 2) lines = lines.slice(0, 1);
  if (complaint) lines = [lines[0] || 'ご期待に沿えず申し訳ございません。', hasBody ? t.industry['不満の2行目'] : t.industry['不満の2行目'].replace('ご意見', '評価')];
  if (!lines.length) return '';
  const closings = t.industry['締め'] || ['またのお越しをお待ちしております。'];
  const recent = (past || []).slice(0, 4);
  const usedEnds = recent.map(p => { const q = String(p).split('\n\n'); return q.length === 4 ? q[2] : (q[1] || '').split('\n').slice(-1)[0]; });
  const picked = t.firstClosing && closings.includes(t.firstClosing) && !recent.length ? pick([t.firstClosing, ...closings], reviewId) : pickFresh(closings, reviewId, usedEnds);
  const end = (!complaint && customClosing(closing, t.industry, review)) || picked;
  const head = complaint ? thanksLine(t.industry, thanksStar) : pickFresh(thanksVariants(t.industry, thanksStar), reviewId, recent.slice(0, 2).map(headOf));
  if (!hasBody && !complaint) return [head, lines[0] + '\n' + end, '-' + t.signature + '-'].join('\n\n');
  // 2026-12-10 社長「内容が重複してたりきもい」：お礼は冒頭の1回だけ。締めの2行目（この度はありがとうございました）は付けない。
  return [head, lines.join('\n'), end, '-' + t.signature + '-'].join('\n\n');
}

// AIの書き癖として止める言い回し（社長指摘「AI感あってわかる」2026-10-28・11-30）
const AI_FEEL = /温かいお言葉|何よりでございます|心より感謝|大変光栄|嬉しく思います。.*嬉し|ご満足いただけ|素敵な時間|特別な時間|お役に立て|今後とも精進|励みにさせて|とのお言葉|嬉しい限りです。.*嬉しい限り|[一-龠ぁ-んァ-ン] [一-龠ぁ-んァ-ン]/u;
const EMOJI = /\p{Extended_Pictographic}/u;

const NO_BODY_WORDS = /感想|意見|お声|お言葉|コメント|読ませて|ご指摘/u;

// 型どおりかを確かめる。返り値は不合格の理由の配列（空なら合格）。
export function checkReply(text, { locationId = '', storeName = '', past = [], star = 5, review = '', hasBody = true } = {}) {
  const ng = [];
  if (!hasBody && NO_BODY_WORDS.test(String(text || ''))) ng.push('本文の無い口コミに感想や意見をもらったと書いている');
  const t = storeTemplate(locationId, storeName);
  const parts = String(text || '').split('\n\n');
  const short = parts.length === 3;
  if (parts.length !== 4 && !short) ng.push('並びが型と違う');
  const heads = [...thanksVariants(t.industry, 5), ...thanksVariants(t.industry, 3)];
  if (!heads.includes(parts[0])) ng.push('1行目が業種のお礼ではない');
  if (Number(star) !== 3 && thanksVariants(t.industry, 3).includes(parts[0]) && !thanksVariants(t.industry, 5).includes(parts[0])) ng.push('星3以外に率直なご感想のお礼を使っている');
  if (parts[parts.length - 1] !== '-' + t.signature + '-') ng.push('署名が正式名ではない');
  const block = (parts[1] || '').split('\n');
  const lineRows = short ? block.slice(0, -1) : block;
  const closeRow = short ? block[block.length - 1] : (parts[2] || '').split('\n')[0];
  const line = lineRows.join('\n');
  if (!line.trim()) ng.push('一言が無い');
  if (lineRows.length > 2) ng.push('一言は2行まで');
  if (short && lineRows.length !== 1) ng.push('本文の無い口コミの短い形は一言1行と締め1行');
  if (!short && (parts[2] || '').includes('\n')) ng.push('締めは1行');
  // 2026-12-10 社長「内容が重複してたりきもい」「生成の質が低い」
  if ((text.match(/ありがとう/g) || []).length > 1) ng.push('お礼が2回ある');
  if ((text.match(/この度は/g) || []).length > 1) ng.push('「この度は」が2回ある');
  if (lineRows.some(s => !s.replace(/[。、.\s　]/g, ''))) ng.push('中身の無い行がある');
  if (/安心(?:いた)?しました|ほっといたしました/u.test(line)) ng.push('店が安心した書き方');
  if ((line.match(/嬉し|うれし|ありがた|喜んでおります/g) || []).length > 1) ng.push('喜びの言葉が重なる');
  if (/お待ちしております/u.test(line)) ng.push('一言に締めの言葉がある');
  // 2026-12-10 社長「時間とか入ってねえよ」：口コミに無い時間・数字を一言に書かない。
  if (review) {
    const rvText = String(review).normalize('NFKC');
    if (/時間/u.test(line) && !/時間|分|hour|min/iu.test(rvText)) ng.push('口コミに無い時間を書いている');
    for (const n of (line.normalize('NFKC').match(/[0-9]+/g) || [])) if (!rvText.includes(n)) ng.push('口コミに無い数字を書いている');
  }
  if (!(t.industry['締め'] || []).includes(closeRow) && !customClosing(closeRow, t.industry)) ng.push('締めが業種の型に無い');
  if (/[!！]/.test(text) || EMOJI.test(text)) ng.push('「！」か絵文字がある');
  const banned = ['ご指摘のとおり', '改めます', '徹底', '教育', '指導', '先生', ...(t.industry['店側の文で使わない語'] || [])];
  for (const w of banned) if (line.includes(w)) ng.push(`使わない語「${w}」`);
  for (const w of (t.industry['使わない語'] || [])) if (text.includes(w)) ng.push(`使わない語「${w}」`);
  if (AI_FEEL.test(line)) ng.push('AIの書き癖の言い回し');
  for (const s of lineRows) {
    const commas = (s.match(/[、,]/g) || []).length;
    if (commas > 1) ng.push('一言の読点が2つ以上');
    if (commas && s.length <= 30) ng.push('30字以下の文に読点');
    if (s.length > 60) ng.push('一言が60字を超える');
  }
  // 不満の型（申し訳ございません＋決まった2行目）は決まった文なので結びの重なりを見ない（check.py と同じ）。
  // 2026-12-14 末尾8字の比較（直近の返信と同じ結び）は下の varietyNg に置き換えた（結びを種類で数え、直近20件の割合も見る）。
  // 2026-12-14 結びと言い回しの偏りを直近20件で数える（「嬉しい限りです」「何よりです」が送った返信の半分を超えていた）。
  if (line && !/申し訳/u.test(lineRows[0] || '')) ng.push(...varietyNg(lineRows[0], past));
  // 2026-12-14 口コミに無い来店の前提・店の設定は、AIの案だけでなく型の一言・予備の一言にも当てる。
  if (review) { const u = findUnsupported(line + '\n' + closeRow, review); for (const w of [...u.storeInfo, ...u.visit]) ng.push(`口コミに無いことを書いている「${w}」`); }
  return [...new Set(ng)];
}

// AIが使えないときの一言（2026-12-01）。口コミの中身から大きなくくりを1つか2つ選び、店の人の言い方で1文にする。
// 社長が承認した一言（KISS BERRY・ほしの）と同じ書き方にそろえる。品名は並べない。
const TOPICS = [
  ['料理', /料理|味|美味|おいし|うま|ランチ|ディナー|メニュー|スープ|チャーハン|麺|鍋|肉|デザート|ケーキ|ドリンク|コーヒー|お茶|delicious|food|tasty|맛|음식/iu],
  ['雰囲気', /雰囲気|店内|内装|インテリア|おしゃれ|落ち着|居心地|空間|音楽|花|atmosphere|interior|분위기|인테리어/iu],
  ['施術', /施術|マッサージ|ほぐ|気持ち|耳かき|整体|リンパ|カッサ|トレーニング|矯正|treatment|massage|마사지/iu],
  ['説明', /説明|わかりやす|分かりやす|丁寧に教え|相談/iu],
  ['対応', /接客|親切|対応|スタッフ|店員|受付|事務|笑顔|気さく|kind|friendly|staff|친절/iu],
];
const PHRASE = {
  料理: 'お料理', 雰囲気: 'お店の雰囲気', 施術: '施術', 説明: '説明', 対応: 'スタッフの対応',
};
const ENDS = ['嬉しい限りです。', '励みになります。', '本当にありがたいです。', 'スタッフ一同喜んでおります。', '心強く感じております。', '何よりの喜びです。'];
export function fallbackLine(review, { locationId = '', storeName = '', reviewId = '', past = [] } = {}) {
  const t = storeTemplate(locationId, storeName);
  const text = String(review || '');
  let hits = TOPICS.filter(([, re]) => re.test(text)).map(([k]) => k);
  if (/接骨院|リラク|ジム/.test(t.industryName)) hits = hits.filter(k => k !== '料理' && k !== '雰囲気' || hits.length === 1);
  hits = hits.slice(0, 2);
  // 2026-12-14 直近20件で使われていない順に結びを選ぶ（同じ数なら口コミIDで散らす）。
  const ranked = freshEndings(ENDS, past);
  const end = ranked.length ? ranked[0] : pick(ENDS, reviewId);
  // 2026-12-10 社長「時間とか入ってねえよ」：口コミに無い「時間」を書かない。
  if (hits.length === 1 && hits[0] === '施術') return `${/ジム/.test(t.industryName) ? 'トレーニング' : '施術'}を気に入っていただけて${end}`;
  if (!hits.length) {
    const calm = freshEndings(ENDS.filter(e => !/スタッフ/.test(e)), past);
    const e2 = calm[0] || pick(ENDS, reviewId);
    const place = /接骨院/.test(t.industryName) ? '当院' : /企業|リフォーム|清掃/.test(t.industryName) ? '私たちの仕事' : 'お店';
    return /当院|仕事/.test(place) ? `${place}を選んでいただき${e2}` : `${place}を気に入っていただけて${e2}`;
  }
  const words = hits.map(k => k === '施術' && /ジム/.test(t.industryName) ? 'トレーニング' : PHRASE[k]);
  const subject = words.length === 2 ? `${words[0]}も${words[1]}も` : `${words[0]}を`;
  if (hits.includes('説明') || hits.includes('対応')) return `${words.length === 2 ? words[0] + 'と' + words[1] : words[0]}にお褒めの言葉をいただき${end}`;
  return `${subject}気に入っていただけて${end}`;
}
