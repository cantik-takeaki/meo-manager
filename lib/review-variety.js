// 口コミ返信の一言の結びと言い回しが偏らないようにする（2026-12-14 社長「これからの分だけ」直す）。
// 送った1,416件を数えると、結びは「嬉しい限りです」372件・「何よりです」348件で、型の決まり「1つの結びは全体の2割まで」を守れていなかった。
// 原因は3つ：①検査が直前4件の末尾8字しか比べていない ②AIの書き癖の置き換えが「嬉しく思います」「嬉しいです」「安心しました」を全部「嬉しい限りです」に寄せていた
// ③AIに直近で多い結びを知らせていなかった。ここで結びと言い回しの種類を決め、検査・置き換え・予備の一言・AIへの指示の4か所で同じ物を使う。
// tools/review-reply/check.py の ENDING_FAMILIES・SKELETONS と同じ並び・同じ判定にしておく。

// 結びの種類（gyoshu.json の「一言の結び」と同じ10種）。行末がこの語で終わればその種類として数える。
export const ENDING_FAMILIES = [
  ['嬉しい限り', /嬉しい限りです。$/u],
  ['何よりです', /何よりです。$/u],
  ['励みになります', /励みになります。$/u],
  ['ありがたいです', /ありがたいです。$/u],
  ['喜んでおります', /喜んでおります。$/u],
  ['ほっとしております', /ほっとしております。$/u],
  ['心強く', /心強く感じております。$/u],
  ['大切に読ませて', /大切に読ませていただきました。$/u],
  ['伝えます', /(?:伝えます|伝えておきます)。$/u],
  ['何よりの喜び', /何よりの喜びです。$/u],
];
// 口コミを言い直して返す骨組み（点検で215件。どれも「〜と言っていただけて〈結び〉」の形で、読む人に機械と分かる）。
export const SKELETONS = [
  ['と言っていただけて', /と言っていただ(?:け|き)/u],
  ['と伺い', /と伺い/u],
  ['と感じていただけて', /と感じていただ(?:け|き)/u],
];
export const WINDOW = 20;      // 偏りを数える直近の件数
export const SHARE = 0.2;      // 1つの結びは直近20件の2割まで
export const NEAR = 4;         // 直近4件と同じ結び・同じ骨組みは使わない

const firstLine = p => (String(p || '').split('\n\n')[1] || '').split('\n')[0];
export function endingOf(line) {
  const s = String(line || '').trim();
  return (ENDING_FAMILIES.find(([, re]) => re.test(s)) || [''])[0];
}
export function skeletonOf(line) {
  const s = String(line || '');
  return (SKELETONS.find(([, re]) => re.test(s)) || [''])[0];
}
// past は送った返信の全文（新しい順）。一言の1行目を取り出して数える。
export function pastLines(past = []) { return past.slice(0, WINDOW).map(firstLine).filter(Boolean); }

// 一言の1行目が直近の返信と比べて偏っていないか。返り値は不合格の理由の配列。
export function varietyNg(line, past = []) {
  const ng = [];
  const lines = pastLines(past);
  const e = endingOf(line), k = skeletonOf(line);
  if (e) {
    if (lines.slice(0, NEAR).some(l => endingOf(l) === e)) ng.push(`直近${NEAR}件と同じ結び「${e}」`);
    const used = lines.filter(l => endingOf(l) === e).length;
    if (lines.length >= 5 && (used + 1) / (lines.length + 1) > SHARE) ng.push(`結び「${e}」が直近${lines.length}件の2割を超える`);
  }
  if (k && lines.slice(0, NEAR).some(l => skeletonOf(l) === k)) ng.push(`直近${NEAR}件と同じ言い回し「${k}」`);
  return ng;
}

// 直近で使われていない順に結びを並べる（置き換えと予備の一言で使う）。
export function freshEndings(candidates, past = []) {
  const lines = pastLines(past);
  const near = new Set(lines.slice(0, NEAR).map(endingOf));
  const count = e => lines.filter(l => endingOf(l) === endingOf('x' + e)).length;
  const over = c => lines.length >= 5 && (count(c) + 1) / (lines.length + 1) > SHARE;
  return candidates.filter(c => !near.has(endingOf('x' + c)) && !over(c)).sort((a, b) => count(a) - count(b));
}

// AIに渡す一文：直近で使った結びと言い回しを避けさせる。
// 一言の文末に使ってよい結び（「〜いただけて」に続けて意味が通るものだけ）。
const USABLE = ['嬉しい限りです。', '何よりです。', '励みになります。', '本当にありがたいです。', 'スタッフ一同喜んでおります。', '心強く感じております。', '何よりの喜びです。'];
export function avoidHint(past = []) {
  const lines = pastLines(past);
  const ends = [...new Set(lines.slice(0, NEAR).map(endingOf).filter(Boolean))];
  const many = ENDING_FAMILIES.map(([n]) => n).filter(n => lines.length >= 5 && lines.filter(l => endingOf(l) === n).length / lines.length >= SHARE);
  const skel = [...new Set(lines.slice(0, NEAR).map(skeletonOf).filter(Boolean))];
  const avoid = [...new Set([...ends, ...many])];
  return (avoid.length ? `この店の直近の返信で「${avoid.join('」「')}」を使ったので、文末にこれらを使わない。` : '') +
    (skel.length ? `「${skel.join('」「')}」の言い回しも使わない。` : '') +
    // 2026-12-15 避ける語だけ渡すと、AIが「〜いただけてスタッフにも伝えます」のようにつながらない文で逃げた。使ってよい結びを渡す。
    `文末は「${freshEndings(USABLE, past).slice(0, 4).join('」「')}」のどれかにする。` +
    '口コミの言葉を「〜と言っていただけて」で言い直すだけの文にしない。口コミのくだけた言葉（めちゃくちゃ・めっちゃ等）は写さない。';
}
