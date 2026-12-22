import test from 'node:test';
import assert from 'node:assert/strict';
import {formatOwnerReply} from '../lib/review-format.js';
import {checkReply,buildReply} from '../lib/review-template.js';

// 2026-12-01 社長確定の型：業種のお礼／一言／締め2行／-正式名-
test('型の並びで組み、何度通しても同じ形になり、正規の濁点を保存する',()=>{
  const first=formatOwnerReply('ご感想をありがとうございます。施術の時間をゆっくり過ごしていただけて励みになります。','イヤーエステ 耳舎','耳かきが気持ちよかった',{reviewId:'r1'});
  assert.match(first,/^(?:この度は|先日は)?ご来店いただきありがとうございます。\n\n施術の時間をゆっくり過ごしていただけて励みになります。\n\n[^\n]+\n\n-イヤーエステ耳舎-$/);
  assert.equal(formatOwnerReply(first,'イヤーエステ 耳舎','耳かきが気持ちよかった',{reviewId:'r1'}),first);
  assert.equal(formatOwnerReply('。゛','耳舎'),'');
  assert.equal(formatOwnerReply('ご感想ありがとうございます。',''),'');
});

test('業種でお礼と締めが変わり、署名は正式名になる',()=>{
  const hoshino=formatOwnerReply('説明と受付の対応にお褒めの言葉をいただき励みになります。','ほしの接骨院・整体院','',{locationId:'locations/2965085144069334569',reviewId:'a'});
  assert.match(hoshino,/^(?:この度は|先日は)?ご来院いただきありがとうございます。/);
  assert.match(hoshino,/\n\n-ほしの接骨院-$/);
  const kiss=formatOwnerReply('ご来店いただきありがとうございます。\n焼き菓子を楽しんでいただけて嬉しいです。','新大久保 フラワーカフェ KISS BERRY （キスベリー）','焼き菓子がおいしかった',{reviewId:'b',maxLines:1});
  assert.match(kiss,/^(?:この度は|先日は)?ご来店いただきありがとうございます。\n\n焼き菓子を楽しんでいただけて嬉しいです。\n\n/);
  assert.match(kiss,/-KISS BERRY-$/);
});

test('一言は1文だけ使い、挨拶だけの文と「！」は落とす',()=>{
  const r=buildReply('温かいご評価をありがとうございます！お料理を気に入っていただけて嬉しい限りです。またお待ちしております。',{storeName:'韓国家庭料理 美名家 （ミナヤ）',reviewId:'c'});
  assert.equal(r.split('\n\n')[1],'お料理を気に入っていただけて嬉しい限りです。');
  assert.doesNotMatch(r,/[!！]/);
});

test('不満の口コミは一言2行で、2行目は業種の決まり文句',()=>{
  const r=buildReply('ご期待に沿えず申し訳ございません。',{storeName:'中国家庭料理 春夏冬',reviewId:'d',complaint:true});
  assert.equal(r.split('\n\n')[1],'ご期待に沿えず申し訳ございません。\nいただいたご意見を店内で共有し見直してまいります。');
});

test('型の検査は「先生」・読点の多さ・AIの書き癖・直近と同じ結び・署名の違いを止める',()=>{
  const base={locationId:'2965085144069334569'};
  const mk=line=>'この度はご来院いただきありがとうございます。\n\n'+line+'\n\nまたのご来院をお待ちしております。\n\n-ほしの接骨院-';
  assert.deepEqual(checkReply(mk('説明と受付の対応にお褒めの言葉をいただき励みになります。'),base),[]);
  assert.ok(checkReply(mk('先生の説明にお褒めの言葉をいただき励みになります。'),base).some(x=>x.includes('先生')));
  assert.ok(checkReply(mk('対応を、丁寧と、言っていただき、励みになります。'),base).some(x=>x.includes('読点')));
  assert.ok(checkReply(mk('温かいお言葉をいただき励みになります。'),base).some(x=>x.includes('AI')));
  const prev=mk('丁寧な説明だと言っていただき励みになります。');
  assert.ok(checkReply(mk('受付の対応を褒めていただき励みになります。'),{...base,past:[prev]}).some(x=>x.includes('結び')));
  assert.ok(checkReply(mk('説明をお褒めいただき心強いです。').replace('-ほしの接骨院-','-ほしの接骨院・整体院-'),base).some(x=>x.includes('署名')));
});

test('AIが使えないときも口コミの中身から型の一言を作り、取り違えない',async()=>{
  const {fallbackLine}=await import('../lib/review-template.js');
  assert.equal(fallbackLine('店内もおしゃれで料理も美味しかった',{storeName:'新大久保 フラワーカフェ KISS BERRY （キスベリー）',reviewId:'k'}).startsWith('お料理もお店の雰囲気も気に入っていただけて'),true);
  assert.doesNotMatch(fallbackLine('醤油ラーメンは優しい味。',{storeName:'中国家庭料理 春夏冬',reviewId:'s'}),/スタッフ/);
  assert.match(fallbackLine('施術が丁寧でした。',{storeName:'イヤーエステ 耳舎',reviewId:'m'}),/^施術を気に入っていただけて/);
  assert.match(fallbackLine('',{storeName:'ほしの接骨院・整体院',reviewId:'h'}),/^当院を選んでいただき/);
});

// 2026-12-07 社長承認「口コミ返信は5か所とも変えて」
test('改訂①：本文のある星4〜5は一言を2行まで使える',()=>{
  const r=formatOwnerReply('アカスリ後の肌の仕上がりを喜んでいただけて嬉しい限りです。担当の明るさまで書いていただきスタッフにも伝えます。','明洞整体院','初めてのアカスリでしたが肌がツルツルになりました',{locationId:'1467186075510941687',reviewId:'m1',star:5});
  assert.equal(r.split('\n\n')[1],'アカスリ後の肌の仕上がりを喜んでいただけて嬉しい限りです。\n担当の明るさまで書いていただきスタッフにも伝えます。');
  assert.deepEqual(checkReply(r,{locationId:'1467186075510941687',star:5}),[]);
  const three=formatOwnerReply('一文目です。二文目です。三文目です。','明洞整体院','良かった',{locationId:'1467186075510941687',reviewId:'m2',star:5});
  assert.equal(three.split('\n\n')[1].split('\n').length,2);
});
test('改訂②：本文の無い口コミは お礼／一言と締め1行／署名 の短い形',()=>{
  const r=formatOwnerReply('星5つの評価を励みにしております。','明洞整体院','',{locationId:'1467186075510941687',reviewId:'m3',star:5});
  const p=r.split('\n\n');
  assert.equal(p.length,3);
  assert.equal(p[1].split('\n')[0],'星5つの評価を励みにしております。');
  assert.doesNotMatch(r,/この度はありがとうございました。/);
  assert.deepEqual(checkReply(r,{locationId:'1467186075510941687',star:5}),[]);
});
test('改訂③：星3は率直なご感想へのお礼で始め、星3以外では使わない',()=>{
  const r=formatOwnerReply('昔ながらの町中華の雰囲気を感じていただけたのは嬉しい限りです。','JEANS中華美食屋','昔ながらの町中華',{locationId:'2627626953772130095',reviewId:'j1',star:3});
  assert.match(r,/^(?:この度は|先日は)?ご来店いただき率直なご感想をありがとうございます。\n\n/);
  assert.deepEqual(checkReply(r,{locationId:'2627626953772130095',star:3}),[]);
  assert.ok(checkReply(r,{locationId:'2627626953772130095',star:5}).some(x=>x.includes('星3以外')));
  const h=formatOwnerReply('丁寧な説明にお褒めの言葉をいただき励みになります。','ほしの接骨院・整体院','説明が丁寧',{locationId:'2965085144069334569',reviewId:'h3',star:3});
  assert.match(h,/^(?:この度は|先日は)?ご来院いただき率直なご感想をありがとうございます。/);
});
test('改訂④：口コミに次の予定があれば締めを合わせ、型に合わない締めは使わない',()=>{
  const r=formatOwnerReply('二日続けてのご来店に店の皆で喜んでおります。','中国家庭料理 春夏冬','次はエビチリ定食を食べたい',{locationId:'2654171132731280268',reviewId:'s1',star:5,closing:'次はエビチリ定食でお待ちしております。'});
  assert.equal(r.split('\n\n')[2],'次はエビチリ定食でお待ちしております。');
  assert.deepEqual(checkReply(r,{locationId:'2654171132731280268',star:5}),[]);
  const bad=formatOwnerReply('お料理を気に入っていただけて嬉しい限りです。','中国家庭料理 春夏冬','おいしい',{locationId:'2654171132731280268',reviewId:'s2',star:5,closing:'ぜひ宴会コースもご利用ください！'});
  assert.doesNotMatch(bad,/宴会/);
});
test('改訂⑤：要望の混ざる星4は不満の型にせず、良かった点のあとに要望を短く受け止める',()=>{
  const r=formatOwnerReply('一生懸命さが伝わったことが担当の何よりの励みです。立地と料金についてのお声も店内で共有いたします。','温熱サロン・カッサ・リンパマッサージ 馨屋','技術は良いが立地と料金が残念',{locationId:'3901960261682938856',reviewId:'k1',star:4,complaint:false});
  assert.equal(r.split('\n\n')[1],'一生懸命さが伝わったことが担当の何よりの励みです。\n立地と料金についてのお声も店内で共有いたします。');
  assert.doesNotMatch(r,/申し訳/);
  assert.deepEqual(checkReply(r,{locationId:'3901960261682938856',star:4}),[]);
});

// 2026-12-10 社長「内容が重複してたりきもい」「生成の質が低い」。Body Innovationで出た返信案を二度と通さない。
test('2026-12-10：お礼の二重・挨拶の流し込み・店が安心した書き方・空の行を止める',()=>{
  const bad1='この度はご来店いただきありがとうございます。\n\n安心して取り組めると言っていただけて嬉しいです。\nこちらこそこれからもサポートいたします。\n\n次は今後とも何卒よろしくお願いいたしますでお待ちしております。\nこの度はありがとうございました。\n\n-Body Innovation 関内店 パーソナルジム×骨格矯正-';
  const ng1=checkReply(bad1,{storeName:'Body Innovation 関内店 パーソナルジム×骨格矯正',star:5});
  assert.ok(ng1.includes('お礼が2回ある')&&ng1.includes('締めが業種の型に無い'),ng1.join('・'));
  const r=formatOwnerReply('安心して通えると言っていただけて嬉しい限りです。','Body Innovation 関内店 パーソナルジム×骨格矯正','とても丁寧でコミュニケーションが取りやすい安心できます。 今後とも何卒よろしくお願いいたします。',{reviewId:'b1',star:5,closing:'次は今後とも何卒よろしくお願いいたしますでお待ちしております。'});
  assert.doesNotMatch(r,/今後とも何卒/);
  assert.equal((r.match(/ありがとう/g)||[]).length,1);
  const bad2='この度はご来店いただきありがとうございます。\n\nよく眠れたとのこと安心いたしました。\n\nまたのお越しをお待ちしております。\n\n-イヤーエステ耳舎-';
  assert.ok(checkReply(bad2,{locationId:'',storeName:'イヤーエステ 耳舎',star:5}).includes('店が安心した書き方'));
  const bad3='この度はご来店いただきありがとうございます。\n\n。\nいただいたご意見を店内で共有し見直してまいります。\n\nまたのお越しをお待ちしております。\n\n-イヤーエステ耳舎-';
  assert.ok(checkReply(bad3,{storeName:'イヤーエステ 耳舎',star:2}).includes('中身の無い行がある'));
});
test('2026-12-10：口コミに無い時間と数字を一言に書かない',()=>{
  const t='この度はご来店いただきありがとうございます。\n\n施術の時間をゆっくり過ごしていただけて励みになります。\n\nまたお疲れの時にお越しください。\n\n-明洞整体院-';
  assert.ok(checkReply(t,{locationId:'1467186075510941687',star:5,review:'気持ちよかったです'}).includes('口コミに無い時間を書いている'));
  const n='この度はご来店いただきありがとうございます。\n\n30分で足が軽くなったと伺い嬉しい限りです。\n\nまたお疲れの時にお越しください。\n\n-明洞整体院-';
  assert.ok(checkReply(n,{locationId:'1467186075510941687',star:5,review:'足が軽くなった'}).includes('口コミに無い数字を書いている'));
  assert.deepEqual(checkReply(n,{locationId:'1467186075510941687',star:5,review:'30分で本当に足が軽くなった'}),[]);
});
test('2026-12-10：社長が承認した明洞整体院の書き方はAIの案の検査に通る',async()=>{
  const {validateReply}=await import('../lib/review-routing.js');
  assert.ok(validateReply({comment:'蒸しタオルが初めてだけど気持ちいい！ サウナ苦手だけど蒸しタオルは平気',starRating:'FIVE'},'サウナが苦手でも蒸しタオルは平気だったと伺い何よりです。',[],2));
  assert.ok(validateReply({comment:'マッサージがとても上手でスッキリしました！お姉さんたちもすごく優しくて居心地が良かったです。',starRating:'FIVE'},'すっきりしていただけて嬉しい限りです。スタッフの優しさと居心地の良さまで感じていただけて何よりです。',[],2));
});

import { customClosing as _cc } from '../lib/review-template.js';
test('口コミの言葉をはめた締めは物や時期の名前だけ通す（2026-12-16「また行きますもお待ちしております」）', () => {
  const ind = { '締め': ['またのお越しをお待ちしております。'] };
  assert.equal(_cc('また行きますもお待ちしております。', ind, '美味しくてお店の雰囲気が素敵 また行きます'), '');
  assert.equal(_cc('次は食べたいでお待ちしております。', ind, '次は食べたい'), '');
  assert.equal(_cc('年末のアカスリもお待ちしております。', ind, '次は年末のアカスリに行きます'), '年末のアカスリもお待ちしております。');
  assert.equal(_cc('アカスリもお待ちしております。', ind, '次はアカスリに行きます'), 'アカスリもお待ちしております。');
  assert.equal(_cc('次はエビチリ定食でお待ちしております。', ind, '次はエビチリ定食を食べたい'), '次はエビチリ定食でお待ちしております。');
});

test('2026-12-22 本文の無い口コミには、星がいくつでも感想・意見をもらったと書かない',()=>{
  const base={locationId:'1403240885809040119',reviewId:'y18'};
  for(const star of [1,2,3,4,5]) for(const complaint of [false,true]) {
    const r=formatOwnerReply(complaint?'ご期待に沿えず申し訳ございません。':'いただいた評価を社内で共有いたします。','宮古島YRCレンタカー','',{...base,star,complaint});
    assert.ok(r); assert.doesNotMatch(r,/感想|意見|お声|お言葉/);
    assert.ok(!checkReply(r,{...base,star,hasBody:false}).some(x=>x.includes('本文の無い')));
  }
  const bad='この度はご利用いただき率直なご感想をありがとうございます。\n\nいただいた評価を社内で共有いたします。\nまたのご利用をお待ちしております。\n\n-宮古島YRCレンタカー-';
  assert.ok(checkReply(bad,{...base,star:3,hasBody:false}).some(x=>x.includes('本文の無い')));
  assert.ok(!checkReply(bad,{...base,star:3}).some(x=>x.includes('本文の無い')));
});
