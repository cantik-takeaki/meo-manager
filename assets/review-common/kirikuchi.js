// 口コミの「書く時の切り口」と書き出しのヒント。
// 口コミの文は作らない。ヒントは全て問いかけの形にし、良し悪しや入れる語を決めつけない。
// 問いかけはAIが作る（/api/generate-content の public_review_questions）。ここの決まった問いは、
// AIが時間内に返さない時と検査に落ちた時の控えで、AIへ渡す言い方の見本も兼ねる。
// 星の数に関係なく全員に同じ切り口を同じ順番で出す。店ごとの商品名や検索語は入れない。
(root => {
  const ANGLES = {
    taste: {
      ja: ['味', 'どの料理や飲み物が印象に残りましたか。', '味付けや量はどう感じましたか。', '誰とどんな場面で食べましたか。'],
      en: ['Taste', 'Which dish or drink stayed with you?', 'How did you find the seasoning and portions?', 'Who were you with, and what was the occasion?'],
      zh: ['味道', '哪道菜或饮品给您留下了印象？', '您觉得调味和分量怎么样？', '您是和谁、在什么场合用餐的？'],
      ko: ['맛', '어떤 음식이나 음료가 기억에 남았나요?', '간과 양은 어떻게 느끼셨나요?', '누구와 어떤 자리에서 드셨나요?']},
    service: {
      ja: ['接客', 'スタッフとどんなやり取りがありましたか。', '案内や声かけはどう感じましたか。'],
      en: ['Service', 'What was your interaction with the staff like?', 'How did you find the way you were looked after?'],
      zh: ['接待', '您和工作人员有过怎样的交流？', '您觉得接待和引导怎么样？'],
      ko: ['응대', '직원과 어떤 대화를 나누셨나요?', '안내와 응대는 어떻게 느끼셨나요?']},
    mood: {
      ja: ['雰囲気', '店内はどんな様子でしたか。', '席や音や明るさはどう感じましたか。', 'どんな時に使う店だと思いましたか。'],
      en: ['Atmosphere', 'What was it like inside?', 'How did you find the seating, sound and lighting?', 'What kind of occasion would you use this place for?'],
      zh: ['氛围', '店内是什么样的感觉？', '您觉得座位、声音和灯光怎么样？', '您觉得这里适合什么场合？'],
      ko: ['분위기', '매장 안은 어떤 모습이었나요?', '좌석과 소리, 조명은 어떻게 느끼셨나요?', '어떤 때 찾을 만한 곳이라고 생각하셨나요?']},
    price: {
      ja: ['値段', '値段と内容のつり合いはどう感じましたか。', '料金の案内はどう感じましたか。'],
      en: ['Price', 'How did the price compare with what you received?', 'How did you find the pricing information?'],
      zh: ['价格', '您觉得价格和内容相比怎么样？', '您觉得价格说明怎么样？'],
      ko: ['가격', '가격과 내용의 균형은 어떻게 느끼셨나요?', '요금 안내는 어떻게 느끼셨나요?']},
    speed: {
      ja: ['待ち時間', '注文から料理が出るまでどのくらいでしたか。', '混み具合はどうでしたか。'],
      en: ['Waiting time', 'How long did your order take to arrive?', 'How busy was it?'],
      zh: ['等候时间', '从点单到上菜大约等了多久？', '当时店里人多吗？'],
      ko: ['대기 시간', '주문 후 음식이 나오기까지 얼마나 걸렸나요?', '매장은 얼마나 붐볐나요?']},
    skill: {
      ja: ['技術', 'どの施術を受けましたか。', '力加減や進め方はどう感じましたか。', '受ける前にどんな希望を伝えましたか。'],
      en: ['Technique', 'Which treatment did you have?', 'How did you find the pressure and the pace?', 'What did you ask for beforehand?'],
      zh: ['手法', '您体验了哪项服务？', '您觉得力度和节奏怎么样？', '开始前您提出了什么要求？'],
      ko: ['기술', '어떤 시술을 받으셨나요?', '강도와 진행 방식은 어떻게 느끼셨나요?', '받기 전에 어떤 점을 요청하셨나요?']},
    clean: {
      ja: ['清潔さ', '店内や設備の様子はどうでしたか。', '気付いたことはありましたか。'],
      en: ['Cleanliness', 'What condition were the space and equipment in?', 'Was there anything you noticed?'],
      zh: ['清洁', '店内和设备的状况怎么样？', '您有没有注意到什么？'],
      ko: ['청결', '실내와 설비의 상태는 어땠나요?', '눈에 띈 점이 있었나요?']},
    access: {
      ja: ['通いやすさ', '予約はどのように取りましたか。', '場所や時間の都合はどうでしたか。'],
      en: ['Ease of visiting', 'How did you make your booking?', 'How did the location and hours work for you?'],
      zh: ['便利性', '您是怎样预约的？', '地点和时间的安排对您来说怎么样？'],
      ko: ['이용 편의', '예약은 어떻게 하셨나요?', '위치와 시간은 이용하기에 어땠나요?']},
    explain: {
      ja: ['説明', 'どんな説明を受けましたか。', '質問や相談はできましたか。'],
      en: ['Explanations', 'What was explained to you?', 'Were you able to ask questions?'],
      zh: ['说明', '您听到了怎样的说明？', '您有机会提问或咨询吗？'],
      ko: ['설명', '어떤 설명을 들으셨나요?', '질문이나 상담을 할 수 있었나요?']},
    coaching: {
      ja: ['指導', 'どんな指導を受けましたか。', '教え方はどう感じましたか。', '通い始めたきっかけは何でしたか。'],
      en: ['Coaching', 'What kind of coaching did you have?', 'How did you find the way it was taught?', 'What made you start?'],
      zh: ['指导', '您接受了怎样的指导？', '您觉得教学方式怎么样？', '您开始来这里的契机是什么？'],
      ko: ['지도', '어떤 지도를 받으셨나요?', '가르치는 방식은 어떻게 느끼셨나요?', '다니기 시작한 계기는 무엇인가요?']},
    work: {
      ja: ['作業', '何を頼みましたか。', '当日の作業はどのように進みましたか。', '時間は予定と比べてどうでしたか。'],
      en: ['The work', 'What did you ask them to do?', 'How did the work go on the day?', 'How did the timing compare with the plan?'],
      zh: ['作业', '您委托了什么？', '当天的作业是怎样进行的？', '时间和预定相比怎么样？'],
      ko: ['작업', '무엇을 맡기셨나요?', '당일 작업은 어떻게 진행되었나요?', '시간은 예정과 비교해 어땠나요?']},
    finish: {
      ja: ['仕上がり', 'どんな仕上がりを希望していましたか。', '出来上がりを見てどう感じましたか。'],
      en: ['Result', 'What kind of result were you hoping for?', 'What did you think when you saw it?'],
      zh: ['成果', '您原本希望做成什么样？', '看到成果时您有什么感受？'],
      ko: ['결과물', '어떤 결과를 원하셨나요?', '완성된 것을 보고 어떻게 느끼셨나요?']},
    proposal: {
      ja: ['提案', '何を相談しましたか。', 'どんな提案がありましたか。'],
      en: ['Proposals', 'What did you consult them about?', 'What did they propose?'],
      zh: ['建议', '您咨询了什么？', '对方提出了怎样的建议？'],
      ko: ['제안', '무엇을 상담하셨나요?', '어떤 제안이 있었나요?']},
    contact: {
      ja: ['連絡', 'やり取りはどのように進みましたか。', '返事の早さはどう感じましたか。'],
      en: ['Communication', 'How did the communication go?', 'How did you find the response time?'],
      zh: ['联系', '沟通是怎样进行的？', '您觉得回复速度怎么样？'],
      ko: ['연락', '연락은 어떻게 이루어졌나요?', '답변 속도는 어떻게 느끼셨나요?']},
    vehicle: {
      ja: ['車', 'どんな車を何に使いましたか。', '車内や乗り心地はどうでしたか。'],
      en: ['The vehicle', 'What did you drive, and what for?', 'How were the interior and the ride?'],
      zh: ['车辆', '您用了什么车，用来做什么？', '车内状况和驾乘感受怎么样？'],
      ko: ['차량', '어떤 차를 어떤 용도로 이용하셨나요?', '차 안과 승차감은 어땠나요?']},
    handover: {
      ja: ['受け渡し', '受け取りと返却はどのように進みましたか。', '場所や時間の都合はどうでしたか。'],
      en: ['Pick-up and return', 'How did pick-up and return go?', 'How did the location and hours work for you?'],
      zh: ['取车还车', '取车和还车是怎样进行的？', '地点和时间的安排对您来说怎么样？'],
      ko: ['인수와 반납', '인수와 반납은 어떻게 진행되었나요?', '위치와 시간은 이용하기에 어땠나요?']},
    concern: {
      ja: ['気になった点', '予想と違ったことはありましたか。', 'どうなっていたらもっと良かったですか。'],
      en: ['Concerns', 'Was anything different from what you expected?', 'What would have made it better?'],
      zh: ['在意的地方', '有没有和预想不同的地方？', '怎样做会更好？'],
      ko: ['아쉬운 점', '예상과 다른 점이 있었나요?', '어떤 점이 달랐다면 더 좋았을까요?']}
  };
  const GROUPS = {
    food: ['taste', 'service', 'mood', 'price', 'speed', 'concern'],
    relax: ['skill', 'service', 'clean', 'access', 'price', 'concern'],
    clinic: ['explain', 'service', 'clean', 'access', 'concern'],
    gym: ['coaching', 'service', 'clean', 'access', 'price', 'concern'],
    beauty: ['finish', 'service', 'clean', 'access', 'price', 'concern'],
    pickup: ['work', 'service', 'explain', 'price', 'contact', 'concern'],
    reform: ['work', 'finish', 'explain', 'price', 'contact', 'concern'],
    rental: ['vehicle', 'service', 'handover', 'price', 'concern'],
    business: ['proposal', 'explain', 'contact', 'finish', 'price', 'concern'],
    general: ['service', 'explain', 'clean', 'price', 'concern']
  };
  // 業種の文字から切り口の組を選ぶ。施術系を先に見ないと「中国式イヤーエステ」が飲食に取られる。
  const BY_BUSINESS = [
    [/整骨|接骨|鍼|灸|治療院/, 'clinic'],
    [/整体|カイロ|マッサージ|指圧|もみほぐし|リラク|足つぼ|足ツボ|エステ|アロマ|リンパ|耳かき/, 'relax'],
    [/ジム|トレーニング|フィットネス|パーソナル/, 'gym'],
    [/美容室|ヘアサロン|ネイル|まつげ|まつ毛|理容|床屋|美容院/, 'beauty'],
    [/カフェ|喫茶|コーヒー|スイーツ|パン屋|ベーカリー|居酒屋|中華|中国料理|四川|韓国料理|家庭料理|郷土料理|料理店|食堂|レストラン|お好み焼|焼肉|寿司|そば|蕎麦|和食|ラーメン|定食|バル|ダイニング|鍋料理/, 'food'],
    [/レンタカー|カーシェア/, 'rental'],
    [/工事|リフォーム|原状回復|建築|内装|塗装/, 'reform'],
    [/運送|配送|物流|引越|回収|自動車|整備|修理/, 'pickup'],
    [/ホームページ|サイト|web|ウェブ|制作|デザイン|広告|マーケティング|映像|動画|不動産/i, 'business']
  ];
  const UI = {
    ja: {stepConfirm: '投稿', manualNext: '手動でコピーしたので次へ', commentTitle: '何について書きますか。', commentIntro: '切り口を選ぶと書き出しのヒントが出ます。選ばずに書いても構いません。', hintTitle: '書き出しのヒント', hintWait: '問いかけを用意しています。', freeLabel: 'ご自身の言葉でお書きください', copy: '書いた文章をコピーして次へ', writeOnGoogle: 'Googleの画面で直接書く', ownWords: '良かった点も気になった点もそのままお書きください。', googleTitle: 'Googleで貼り付けて投稿', googleTitleDirect: 'Googleで感想を書いて投稿', copied: 'ご自身で書いた文章をコピーしました。', direct: 'Googleの画面でご自身の言葉でお書きください。', googleHow2: '評価を選んで文章を貼り付けます。', googleHow2Direct: '評価を選んで感想を書きます。', backWriting: '感想の入力に戻る'},
    en: {stepConfirm: 'Post', manualNext: 'I copied the text manually. Continue', commentTitle: 'What would you like to write about?', commentIntro: 'Choose a topic to see a few questions that may help you start. You can also write without choosing one.', hintTitle: 'Questions to get you started', hintWait: 'Preparing a few questions.', freeLabel: 'Write in your own words', copy: 'Copy what I wrote and continue', writeOnGoogle: 'Write directly on Google', ownWords: 'Please write what you honestly thought, good or bad.', googleTitle: 'Paste your review on Google', googleTitleDirect: 'Write your review on Google', copied: 'The text you wrote has been copied.', direct: 'Please write in your own words on Google.', googleHow2: 'Choose a rating and paste your text.', googleHow2Direct: 'Choose a rating and write your comments.', backWriting: 'Back to my comments'},
    zh: {stepConfirm: '发布', manualNext: '我已手动复制，继续', commentTitle: '您想写哪方面的内容？', commentIntro: '选择一个角度后会出现几个提示问题。不选择也可以直接书写。', hintTitle: '开头提示', hintWait: '正在准备提示问题。', freeLabel: '请用您自己的话书写', copy: '复制我写的文字并继续', writeOnGoogle: '直接在Google页面书写', ownWords: '满意的地方和在意的地方都请如实书写。', googleTitle: '在Google粘贴文字并发布', googleTitleDirect: '在Google书写感想并发布', copied: '您写的文字已复制。', direct: '请在Google页面用您自己的话书写。', googleHow2: '选择评分并粘贴文字。', googleHow2Direct: '选择评分并写下感想。', backWriting: '返回填写感想'},
    ko: {stepConfirm: '게시', manualNext: '직접 복사했습니다. 다음으로', commentTitle: '어떤 점에 대해 쓰시겠어요?', commentIntro: '주제를 선택하면 첫 문장에 도움이 되는 질문이 나옵니다. 선택하지 않고 써도 됩니다.', hintTitle: '첫 문장 힌트', hintWait: '질문을 준비하고 있습니다.', freeLabel: '직접 자신의 말로 적어 주세요', copy: '작성한 글을 복사하고 다음으로', writeOnGoogle: 'Google 화면에서 직접 쓰기', ownWords: '좋았던 점도 아쉬웠던 점도 그대로 적어 주세요.', googleTitle: 'Google에서 글을 붙여넣고 게시', googleTitleDirect: 'Google에서 소감을 쓰고 게시', copied: '직접 작성하신 글을 복사했습니다.', direct: 'Google 화면에서 자신의 말로 적어 주세요.', googleHow2: '별점을 선택하고 글을 붙여넣습니다.', googleHow2Direct: '별점을 선택하고 소감을 적습니다.', backWriting: '소감 입력으로 돌아가기'}
  };
  function groupFor(text) { return (BY_BUSINESS.find(([re]) => re.test(text || '')) || [0, 'general'])[1]; }
  // AIに問いかけを頼む。送るのは店と切り口と言語だけで、星の数とお客様が打った文は送らない。
  // 返事が無い・遅い・形が違う時は null を返し、呼んだ側が決まった問いを出す。
  const answers = new Map();
  function askAI(store, group, angle, lang, qrToken) {
    const key = [store, group, angle, lang].join('|');
    if (!answers.has(key)) answers.set(key, (async () => {
      const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 7000);
      try {
        const r = await fetch('/api/generate-content', {method: 'POST', headers: {'Content-Type': 'application/json'}, signal: stop.signal,
          body: JSON.stringify({type: 'public_review_questions', locationId: store, group, angle, language: lang, qrToken})});
        const d = r.ok ? await r.json() : {};
        const good = d.source === 'ai' && Array.isArray(d.questions) && d.questions.length >= 2 && d.questions.length <= 3
          && d.questions.every(q => typeof q === 'string' && q.length <= 90 && /[?？]$|か。$/.test(q));
        return good ? d.questions : null;
      } catch { return null; } finally { clearTimeout(timer); }
    })());
    return answers.get(key);
  }
  // 1度に出すのは選んだ切り口1つ分だけ（2〜3個）。入力欄には何も書き込まない。待つ間も入力はできる。
  function mount({chips, box, title, list, group, lang, chipClass = 'point', store = '', qrToken = '', onAI = () => {}}) {
    let current = mount.current;
    const keys = GROUPS[group] || GROUPS.general;
    const words = key => ANGLES[key][lang] || ANGLES[key].ja;
    const fill = lines => list.replaceChildren(...lines.map(q => { const li = document.createElement('li'); li.textContent = q; return li; }));
    const draw = () => {
      const angle = mount.current = current, turn = ++mount.turn;
      [...chips.children].forEach(b => { const on = b.dataset.angle === angle; b.setAttribute('aria-pressed', String(on)); b.classList.toggle('on', on); });
      box.hidden = !keys.includes(angle);
      list.removeAttribute('aria-busy');
      if (box.hidden) return fill([]);
      if (!store) return fill(words(angle).slice(1));
      list.setAttribute('aria-busy', 'true');
      fill([(UI[lang] || UI.ja).hintWait]);
      askAI(store, GROUPS[group] ? group : 'general', angle, lang, qrToken).then(questions => {
        if (turn !== mount.turn) return; // 待つ間に別の切り口や言語へ変わっていたら捨てる
        list.removeAttribute('aria-busy');
        fill(questions || words(angle).slice(1));
        if (questions && !mount.counted.has(questions)) { mount.counted.add(questions); onAI(); }
      });
    };
    title.textContent = (UI[lang] || UI.ja).hintTitle;
    chips.replaceChildren(...keys.map(key => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = chipClass; b.dataset.angle = key; b.textContent = words(key)[0];
      b.addEventListener('click', () => { current = current === key ? null : key; draw(); });
      return b;
    }));
    draw();
  }
  mount.turn = 0;
  mount.counted = new WeakSet();
  mount.current = null;
  const api = {ANGLES, GROUPS, UI, groupFor, mount};
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.reviewHints = api;
})(typeof window === 'object' ? window : globalThis);
