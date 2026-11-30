// 2026-11-30 選んだ品目と項目から、1つの段落の自然な口コミの下書きを組む（箇条書きにしない）。
// 社長叱責「これで生成しても箇条書きで出てきただけ」。句点ごとに改行しない。読点は1文に1つまで。
(() => {
  const pick = a => a[Math.floor(Math.random() * a.length)];
  // 3品までは「AとBとC」、4品以上は先頭2品＋「など」（1文60字以内に収めるため）
  const joinItems = xs => xs.length <= 1 ? xs.join('') : xs.length <= 3 ? xs.slice(0, -1).join('と') + 'と' + xs[xs.length - 1] : xs[0] + 'や' + xs[1] + 'など';
  const ITEM = {
    food: xs => pick([`${joinItems(xs)}を頼みましたがどれも美味しかったです。`, `${joinItems(xs)}をいただき${xs.length > 1 ? 'どれも' : 'とても'}美味しかったです。`, `今回は${joinItems(xs)}を注文して${xs.length > 1 ? 'どれも' : ''}美味しくいただきました。`]),
    relax: xs => pick([`${joinItems(xs)}をお願いしました。`, `今回は${joinItems(xs)}を受けました。`, `${joinItems(xs)}をお願いしたのですが選んで正解でした。`]),
    gym: xs => pick([`${joinItems(xs)}を受けました。`, `今回は${joinItems(xs)}でお世話になりました。`]),
    clinic: xs => pick([`${joinItems(xs)}を受けました。`, `今回は${joinItems(xs)}でお世話になりました。`]),
  };
  // 項目→つなぎの形（〜で／〜く）。終わりの文は別に持つ。
  const CLAUSE = {
    'スタッフが丁寧': ['スタッフの方の対応も丁寧で', '店員さんの接客も丁寧で'], 'スタッフの対応が良い': ['スタッフの方の対応も良く'],
    '雰囲気が良い': ['お店の雰囲気も良く', '落ち着いた雰囲気で'], '清潔感がある': ['店内も清潔で', '清潔感もあって'],
    '提供が早い': ['料理が出てくるのも早く'], 'コスパが良い': ['値段もお手頃で', 'お値段も手頃で'],
    '施術が丁寧': ['施術も丁寧で', '一つひとつ丁寧に施術してもらえて'], '力加減がちょうど良い': ['力加減もちょうど良く'],
    '説明が分かりやすい': ['説明も分かりやすく'], '予約が取りやすい': ['予約も取りやすく'],
    '指導が丁寧': ['指導も丁寧で'], '自分に合ったメニュー': ['自分に合ったメニューを組んでもらえて'], '設備が清潔': ['設備も清潔で'],
    '料理が美味しい': ['どの料理も美味しく'], '料理がおいしい': ['どの料理も美味しく'],
  };
  const CLOSE_MID_BY = {food: ['とても満足です。', '居心地が良かったです。', '気持ちよく過ごせました。', '大満足です。', 'くつろげる時間でした。'], relax: ['とても満足です。', '居心地が良かったです。', '気持ちよく過ごせました。', '大満足です。', 'くつろげる時間でした。'], gym: ['とても満足です。', '大満足です。', 'これなら頑張れそうです。', '安心して通えそうです。'], clinic: ['安心してお任せできました。', 'とても満足です。']};
  const AFTER = {
    '体が楽になった': ['終わったあとは体がすっきり軽くなりました。', '帰る頃には体がだいぶ楽で驚くほどです。', '体が軽くなって帰り道も楽でした。'],
    '変化を感じられた': ['少しずつ体の変化も感じられています。'], '続けやすい': ['無理なく続けられそうです。'],
  };
  const NEG = {
    '料理が出るまで待った': '料理が出るまで少し待ちました', '改善してほしい点があった': '気になる点も少しありました',
    '力加減が合わなかった': '力加減が少し合わないところもありました', '説明が足りなかった': '説明がもう少しあると助かりました',
    '予約時間から待った': '予約の時間から少し待ちました', '説明が足りなかった。': '説明がもう少しあると助かりました',
  };
  const END = {
    'また来たい': ['また伺いたいと思います。', 'また行きたいです。', '近いうちにまた来ます。'],
    'おすすめしたい': ['友人にも勧めたいお店です。', '人にも勧めたいと思いました。'], '人に勧めたい': ['友人にも勧めたいお店です。'],
    '感謝を伝えたい': ['ありがとうございました。'],
  };
  const PROSE = {'アカスリ＋リンパ':'アカスリとオイルリンパ','トレーニング':'トレーニング'};
  function compose(kind, items, points, free) {
    const out = [];
    const f = String(free || '').trim();
    if (f) out.push(/[。！？!?]$/.test(f) ? f : f + '。');
    items = items.map(x => PROSE[x] || x);
    // 組み合わせの品（アカスリとオイルリンパ）を選んだら、中に含まれる単品は外す
    items = items.filter((x, i) => !items.some((y, j) => j !== i && y !== x && y.includes(x)));
    items = [...new Set(items)];
    if (items.length) out.push((ITEM[kind] || ITEM.relax)(items));
    const cl = points.filter(p => CLAUSE[p] && !(items.length && /料理が(おいしい|美味しい)/.test(p))).map(p => pick(CLAUSE[p]));
    const mids = [...(CLOSE_MID_BY[kind] || CLOSE_MID_BY.relax)].sort(() => Math.random() - 0.5);
    for (let i = 0; i < cl.length; i += 2) out.push(cl[i] + (cl[i + 1] || '') + mids[(i / 2) % mids.length]);
    points.filter(p => AFTER[p]).forEach(p => out.push(pick(AFTER[p])));
    const neg = points.filter(p => NEG[p]).map(p => NEG[p]);
    const hasEnd = points.some(p => END[p]);
    if (neg.length) out.push(neg.join('し') + (hasEnd ? 'がそれ以外は満足です。' : pick(['がまた利用したいと思います。', 'が全体としては満足です。'])));
    const ends = points.filter(p => END[p]).map(p => pick(END[p]));
    out.push(...ends.slice(0, 2));
    return out.join('');
  }
  window.reviewCompose = compose;
})();
