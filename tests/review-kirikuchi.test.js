import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import hints from '../assets/review-common/kirikuchi.js';
const LANGS=['ja','en','zh','ko'];
const PAGES=['review.html','review-approved.html','review-cantik.html','review-hoshino.html','review-farm-mujaki.html'];
const SCRIPTS=['approved','cantik','hoshino'].map(n=>`assets/review-${n}/review.js`);
const read=f=>readFileSync(new URL('../'+f,import.meta.url),'utf8');
test('切り口のヒントは4言語とも2〜3個の問いかけだけにする',()=>{
 for(const [key,angle] of Object.entries(hints.ANGLES)){
  assert.deepEqual(Object.keys(angle),LANGS,key);
  for(const lang of LANGS){
   const [label,...questions]=angle[lang];
   assert.ok(label,key+lang);assert.ok(questions.length>=2&&questions.length<=3,key+lang);
   assert.equal(questions.length,angle.ja.length-1,key+lang);
   for(const q of questions)assert.match(q,lang==='ja'?/か。$/:/[?？]$/,q);
  }
 }
});
test('どの業種にも気になった点の切り口があり星や褒め言葉を指定しない',()=>{
 for(const [group,keys] of Object.entries(hints.GROUPS)){assert.ok(keys.includes('concern'),group);for(const k of keys)assert.ok(hints.ANGLES[k],k);}
 assert.doesNotMatch(JSON.stringify(hints.ANGLES),/星|★|美味し|おいし|おすすめ|五つ|delicious|recommend|stars?\b|好吃|推荐|맛있|추천/i);
});
test('画面の文言は4言語で同じ項目がそろう',()=>{
 for(const lang of LANGS)assert.deepEqual(Object.keys(hints.UI[lang]).sort(),Object.keys(hints.UI.ja).sort(),lang);
});
test('店の業種から切り口の組を選ぶ',()=>{
 for(const [text,group] of [['中国式イヤーエステ','relax'],['接骨院','clinic'],['韓国料理店','food'],['レンタカー','rental'],['Web制作会社','business'],['','general'],[undefined,'general']])assert.equal(hints.groupFor(text),group,text);
});
test('口コミの画面はAIの文を受け取らずお客様が打った文だけをコピーする',()=>{
 for(const f of [...PAGES,...SCRIPTS]){
  const s=read(f);
  assert.doesNotMatch(s,/generate-content|reviewCompose|reviewChoices|goodPoints|下書き/,f);
  assert.doesNotMatch(s,/id="(draft|draftText|generate|genBtn|regenerate|regenBtn)"/,f);
  for(const m of s.matchAll(/clipboard\.writeText\((.*?)\);/g))assert.match(m[1],/^(\$\('freeWord'\)|freeWord)\.value$/,f);
 }
});
test('口コミの画面は星の数で行き先を分けない',()=>{
 for(const f of [...PAGES,...SCRIPTS])assert.doesNotMatch(read(f),/lowThreshold\s*\|\||if\s*\(\s*(rating|RATING)\s*[<>]/,f);
});
test('画面が使う部品のIDがHTMLにそろっている',()=>{
 for(const n of ['approved','cantik','hoshino']){
  const html=read(`review-${n}.html`),js=read(`assets/review-${n}/review.js`);
  for(const m of js.matchAll(/\$\('([A-Za-z0-9]+)'\)/g))assert.ok(html.includes(`id="${m[1]}"`),n+':'+m[1]);
  for(const m of html.matchAll(/data-i18n="([A-Za-z0-9]+)"/g))assert.ok(hints.UI.ja[m[1]]||new RegExp(`["' ,{]${m[1]}["']?:|\\.${m[1]}=`).test(js),n+':'+m[1]);
 }
});
