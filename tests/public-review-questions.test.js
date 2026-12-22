import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import hints from '../assets/review-common/kirikuchi.js';
import itemWords from '../lib/review-item-words.js';
import handler from '../api/generate-content.js';
import {publicQuestions,parseQuestions,questionPrompt,questionProblem,fixedQuestions} from '../lib/public-review-questions.js';
const FOOD='locations_5578260952676210890',CLINIC='locations_2965085144069334569';
const GOOD={ja:['どの料理が印象に残りましたか。','味の濃さはどう感じましたか。'],en:['Which dish do you remember?','How was the seasoning?'],zh:['哪道菜让您印象深刻？','您觉得味道浓淡怎么样？'],ko:['어떤 음식이 기억에 남았나요?','간은 어떻게 느끼셨나요?']};
async function call(body,reply,{survey={qrEnabled:true},managed=[],allow=true,headers={},wait=200}={}){
 const out={status:200,prompts:[]};
 const res={setHeader(){},status(c){out.status=c;return this;},json(d){out.body=d;return this;}};
 const req={method:'POST',headers:{host:'example.test',origin:'https://example.test',...headers},body};
 await publicQuestions(req,res,async(p,o)=>{out.prompts.push(p);const t=await reply();return o.validateResponse(t)?t:'';},async k=>k.startsWith('survey_')?survey:managed,async()=>allow,wait);
 return out;
}
test('4言語ともAIの問いかけが検査に通ればそのまま返す',async()=>{
 for(const language of Object.keys(GOOD)){
  const r=await call({locationId:FOOD,angle:'taste',language},async()=>JSON.stringify(GOOD[language]));
  assert.deepEqual(r.body,{source:'ai',questions:GOOD[language]},language);
 }
});
test('AIが落ちた・遅い・決まりから外れた時は決まった問いを返す',async()=>{
 const bad=[async()=>'',async()=>{throw new Error('停止');},()=>new Promise(r=>setTimeout(r,400,JSON.stringify(GOOD.ja))),async()=>'とても美味しかったです。',async()=>'["料理がおいしかったです。","また行きたいと思います。"]',async()=>'["どの料理が印象に残りましたか。"]',async()=>JSON.stringify([...GOOD.ja,'席はどうでしたか。','音はどうでしたか。'])];
 for(const reply of bad)for(const language of ['ja','en','zh','ko']){
  const r=await call({locationId:FOOD,angle:'taste',language},reply,{wait:50});
  assert.deepEqual(r.body,{source:'fixed',questions:fixedQuestions('taste',language)});
 }
});
test('決まりから外れた問いは理由ごとに落とす',()=>{
 for(const [q,language,why] of [
  ['どの料理が印象に残りましたか。','ja',''],['席の広さはどう感じましたか？','ja',''],
  ['カムジャタンの辛さはどうでしたか。','ja','品名'],['足裏ケアの強さはどうでしたか。','ja','品名'],
  ['スタッフの丁寧な対応はどうでしたか。','ja','褒める語'],['良かった点はどこですか。','ja','褒める語'],['一番良かったことは何ですか。','ja','褒める語'],
  ['施術の後に体は楽になりましたか。','ja','効き目'],['どこの痛みで来院しましたか。','ja','効き目'],['受ける前と後で違いはありましたか。','ja','効き目'],
  ['説明は分かりやすかったですか。','ja','良い方への誘導'],['納得できるまで説明はありましたか。','ja','良い方への誘導'],['Was the explanation easy to follow?','en','良い方への誘導'],['说明清楚吗？','zh','良い方への誘導'],['음식은 입에 맞으셨나요?','ko','良い方への誘導'],['How did your body feel?','en','効き目'],
  ['星はいくつ付けますか。','ja','評価への誘導'],['口コミに何を書きますか。','ja','評価への誘導'],
  ['料理が出るのが早かったです。どうでしたか。','ja','言い切りの文'],['接客が良かったです。','ja','問いの形でない'],
  ['味はどうでしたか！','ja','記号'],['あ'.repeat(40)+'か。','ja','字数'],['How was the food?','ja','問いの形でない'],
  ['Did the treatment relieve your pain?','en','効き目'],['Would you recommend it?','en','褒める語'],['How many stars?','en','評価への誘導'],
  ['您满意吗？','zh','褒める語'],['疼痛缓解了吗？','zh','効き目'],['만족하셨나요?','ko','褒める語'],['통증은 어땠나요?','ko','効き目']
 ])assert.equal(questionProblem(q,language),why,q);
});
test('決まった問いも同じ検査に通る',()=>{
 for(const angle of Object.keys(hints.ANGLES))for(const language of ['ja','en','zh','ko'])
  assert.deepEqual(parseQuestions(JSON.stringify(fixedQuestions(angle,language)),language),fixedQuestions(angle,language),angle+language+fixedQuestions(angle,language).map(q=>questionProblem(q,language)));
});
test('落ちた問いだけを外し2問以上残れば出す',()=>{
 assert.deepEqual(parseQuestions(JSON.stringify([...GOOD.ja,'おすすめの料理は何ですか。']),'ja'),GOOD.ja);
 assert.equal(parseQuestions(JSON.stringify([GOOD.ja[0],GOOD.ja[0],'おすすめの料理は何ですか。']),'ja'),null);
});
test('指示文に店名・品名・星・お客様が打った文を渡さない',async()=>{
 const r=await call({locationId:CLINIC,angle:'explain',language:'ja',group:'food',rating:1,free:'腰が痛い',name:'ほしの'},async()=>'');
 assert.equal(r.prompts.length,1);assert.match(r.prompts[0],/接骨院/);assert.doesNotMatch(r.prompts[0],/飲食店|ほしの|腰が痛い|rating/);
 for(const [group,keys] of Object.entries(hints.GROUPS))for(const a of keys)for(const w of itemWords)assert.ok(!questionPrompt(group,a,'ja').includes(w),group+a+w);
});
test('知らない店・切り口・言語・止めたQR・回数超えはAIを呼ばない',async()=>{
 const ok=async()=>JSON.stringify(GOOD.ja),base={locationId:FOOD,angle:'taste',language:'ja'};
 for(const [body,option,status] of [
  [{...base,angle:'explain'},{},400],[{...base,angle:'__proto__'},{},400],[{...base,language:'fr'},{},400],[{...base,locationId:'locations_unknown',group:'food'},{survey:null},400],
  [{...base,locationId:'locations_unknown'},{},400],[base,{survey:{qrEnabled:false}},403],[base,{survey:{qrEnabled:true,qrToken:'x'}},403],[base,{allow:false},429],[base,{headers:{origin:'https://other.test'}},403]
 ]){const r=await call(body,ok,option);assert.equal(r.status,status,JSON.stringify(body));assert.equal(r.prompts.length,0);}
 const other=await call({locationId:'locations_1',group:'reform',angle:'work',language:'ja'},ok,{survey:null,managed:[{locId:'locations/1'}]});
 assert.equal(other.body.source,'ai');
});
test('完成した口コミの文を返す入口は閉じている',async()=>{
 for(const type of ['public_review_draft','review_draft']){
  let status,body;await handler({method:'POST',headers:{},body:{type,locationId:FOOD,selected:['料理がおいしい'],words:['料理がおいしい'],language:'ja'}},{setHeader(){},status(c){status=c;return this;},json(d){body=d;return this;}});
  assert.equal(status,410);assert.deepEqual(Object.keys(body),['error']);
 }
});
test('品名の一覧は画面の品目とそろっている',()=>{
 const s=readFileSync(new URL('../assets/review-common/items.js',import.meta.url),'utf8');
 const all=JSON.parse(s.slice(s.indexOf('{'),s.lastIndexOf('}')+1));
 assert.deepEqual([...itemWords].sort(),[...new Set(Object.values(all).flatMap(v=>v.items))].sort());
});
