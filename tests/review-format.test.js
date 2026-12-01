import test from 'node:test';
import assert from 'node:assert/strict';
import {formatOwnerReply} from '../lib/review-format.js';
import {checkReply,buildReply} from '../lib/review-template.js';

// 2026-12-01 社長確定の型：業種のお礼／一言／締め2行／-正式名-
test('型の並びで組み、何度通しても同じ形になり、正規の濁点を保存する',()=>{
  const first=formatOwnerReply('ご感想をありがとうございます。施術の時間をゆっくり過ごしていただけて励みになります。','イヤーエステ 耳舎','耳かきが気持ちよかった',{reviewId:'r1'});
  assert.match(first,/^この度はご来店いただきありがとうございます。\n\n施術の時間をゆっくり過ごしていただけて励みになります。\n\n[^\n]+\nこの度はありがとうございました。\n\n-イヤーエステ耳舎-$/);
  assert.equal(formatOwnerReply(first,'イヤーエステ 耳舎','耳かきが気持ちよかった',{reviewId:'r1'}),first);
  assert.equal(formatOwnerReply('。゛','耳舎'),'');
  assert.equal(formatOwnerReply('ご感想ありがとうございます。',''),'');
});

test('業種でお礼と締めが変わり、署名は正式名になる',()=>{
  const hoshino=formatOwnerReply('説明と受付の対応にお褒めの言葉をいただき励みになります。','ほしの接骨院・整体院','',{locationId:'locations/2965085144069334569',reviewId:'a'});
  assert.match(hoshino,/^この度はご来院いただきありがとうございます。/);
  assert.match(hoshino,/\n\n-ほしの接骨院-$/);
  const kiss=formatOwnerReply('ご来店いただきありがとうございます。\n焼き菓子を楽しんでいただけて嬉しいです。','新大久保 フラワーカフェ KISS BERRY （キスベリー）','',{reviewId:'b'});
  assert.match(kiss,/^この度はご来店いただきありがとうございます。\n\n焼き菓子を楽しんでいただけて嬉しいです。\n\n/);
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
  const mk=line=>'この度はご来院いただきありがとうございます。\n\n'+line+'\n\nまたのご来院をお待ちしております。\nこの度はありがとうございました。\n\n-ほしの接骨院-';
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
  assert.match(fallbackLine('施術が丁寧でした。',{storeName:'イヤーエステ 耳舎',reviewId:'m'}),/^施術の時間を/);
  assert.match(fallbackLine('',{storeName:'ほしの接骨院・整体院',reviewId:'h'}),/^当院を選んでいただき/);
});
