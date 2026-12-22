// 口コミの画面で、お客様が選んだ切り口に合う問いかけをAIに作らせる。
// 口コミの文は作らせない。返事は1問ずつ機械で確かめて落ちた問いを外し、2問に足りなければ決まった問い（kirikuchi.js）を返す。
import {sameOrigin} from '../api/_auth.js';
import {kvGet} from '../api/_kv.js';
import {allowRequest,publicStoreGroups} from './public-review-draft.js';
import hints from '../assets/review-common/kirikuchi.js';
import itemWords from './review-item-words.js';

const LANGUAGES={ja:'日本語',en:'英語',zh:'簡体字の中国語',ko:'韓国語'};
const BUSINESS={food:'飲食店',relax:'整体やリラクゼーションの店',clinic:'接骨院',gym:'運動の指導をするジム',beauty:'美容の店',pickup:'出張して作業をする会社',reform:'住まいのリフォームや工事の会社',rental:'レンタカーの店',business:'企業から仕事を受ける制作会社',general:'店舗'};
// 英語は1語が長いので字数の上限を分ける。ほかの3言語は40字。
const LIMIT={ja:40,zh:40,ko:40,en:90};
export const fixedQuestions=(angle,language)=>hints.ANGLES[angle][language].slice(1);

// 店名・地名・品名・検索で狙う語・星の数・お客様が打った文は渡さない。渡していない物は問いかけに混ざらない。
export function questionPrompt(group,angle,language){
 return `お店を利用した人が、自分の言葉で感想を書き始めるための問いかけを作ってください。
【業種】${BUSINESS[group]}
【お客様が選んだ切り口】${hints.ANGLES[angle].ja[0]}
【言語】${LANGUAGES[language]}
【言い方の見本】
${fixedQuestions(angle,language).join('\n')}

【決まり】
- 問いかけだけを3つ返す。口コミの文、文例、答えの例は書かない。
- 3つとも選ばれた切り口について聞く。見本と同じ文は使わず、その業種の利用の場面が思い浮かぶ聞き方にする。
- 良かった人も不満だった人も同じように答えられる聞き方にする。「どう感じましたか」のように中立に聞く。
- 「分かりやすかったですか」のように、「はい」と答えると褒めたことになる聞き方はしない。「説明はどうでしたか」のように聞く。
- 「丁寧」「満足」「おいしい」「おすすめ」のような褒める語や、良かった前提の聞き方は使わない。
- 星の数、評価、点数、口コミ、投稿、再訪の予定には触れない。
- 料理名、施術名、商品名、店名、地名は書かない。「どの料理」「どの施術」のように聞く。
- 受ける前と後の違い、効果、体の変化、痛み、症状、悩み、体の部位、体調、病気には触れない。
- 1問は${language==='en'?'60文字前後、長くても80文字':'20字前後、長くても30字'}の1文にする。1問で聞くことは1つだけにし、普段の話し言葉で書く。文末は${language==='ja'?'「か。」':'疑問符'}にする。
- 絵文字と感嘆符は使わない。
- 問いは3つとも必ず${LANGUAGES[language]}で書く。${language==='ja'?'':'日本語では書かない。'}
- 出力はJSONの配列だけにする。例：["問い1","問い2","問い3"]`;
}

const compact=s=>s.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu,'');
const ITEMS=itemWords.map(compact);
const SCRIPT={ja:/[ぁ-ん]/u,en:/^[\x20-\x7e’]+$/u,zh:/^(?=.*\p{Script=Han})[^ぁ-んァ-ヶ가-힣]+$/u,ko:/[가-힣]/u};
const END={ja:/か[。？?]$/u,en:/\?$/u,zh:/[？?]$/u,ko:/[？?]$/u};
// 星や評価への誘導
const RATING=/星|★|☆|[0-9０-９一二三四五]つ星|評価|点数|満点|口コミ|クチコミ|レビュー|投稿|rating|\bstars?\b|review|评价|评分|打分|星级|好评|별점|평점|리뷰|후기/iu;
// 良かった前提の聞き方と褒める語
const PRAISE=/丁寧|親切|満足|美味し|おいし|おすすめ|お勧め|薦め|最高|素敵|素晴らし|感動|安心|嬉し|うれし|気に入|快適|居心地の良|また(?:来|行|利用)|再訪|よかった(?:点|こと|ところ)|良かった(?:点|こと|ところ)|(?:一番|特に|最も)(?:良|よ)かった|delicious|tasty|recommend|excellent|amazing|wonderful|satisf|enjoy|favou?rite|\blove[ds]?\b|\bbest\b|friendly|come back|visit again|好吃|美味|推荐|满意|最好|喜欢|亲切|周到|再来|再次|맛있|추천|만족|최고|친절|마음에 들|좋았던|다시 (?:방문|오)/iu;
// 「はい」と答えると褒めたことになる聞き方
const LEADING=/(?:やす|[^と]よ|[^と]良|早|速|広|明る|近|安|楽し)かったですか|納得でき|十分に|口に合|スムーズ|きれいでしたか|綺麗でしたか|^(?:was|were|did|do|does|is|are|had|have|could)\b.*\b(?:easy|easily|clear|clearly|helpful|good|nice|polite|comfortable|enough|smooth|smoothly|well)\b|(?:清楚|方便|容易|合适|舒服|舒适|符合|相符|顺利|干净|好).{0,6}吗|쉽게|쉬웠|편했|편하셨|맞으셨|맞았|충분|깨끗했|좋았나|좋으셨|원활/iu;
// 効き目と体の変化
const EFFECT=/前と後|前後|(?:施術|受けた|終わった|帰った)(?:の)?(?:後|あと)|翌日|before and after|afterwards|前后|之后|전과 후|전후|받은 후|효능|効果|効き|悩み|部位|効い|改善|治|痛|症状|体調|不調|変化|疲れ|(?:楽|らく|軽く)に?な|ほぐれ|こり|コリ|姿勢|痩せ|やせ|病|けが|怪我|discomfort|\baches?\b|\bsore|effect|improve|relie[fv]|\bpain|symptom|better after|heal|cure|\bbody\b|recover|效果|改善|缓解|疼|痛|症状|身体.{0,4}(?:变|感)|治疗|효과|개선|통증|증상|치료|몸.{0,5}(?:변|느|가벼)|회복|나아/iu;
// 問いの途中に言い切りの文が混ざった形（口コミの文や答えの例）
const STATEMENT=/[。！!.．](?=.)|(?:でした|ました|です|ます|と思います)(?:。|$)/u;
export function questionProblem(q,language,used=[]){
 if(typeof q!=='string'||!q.trim())return '空';
 if([...q].length>LIMIT[language])return '字数';
 if(/[!！\r\n「」『』"“”]|\p{Extended_Pictographic}/u.test(q))return '記号';
 if(!END[language].test(q))return '問いの形でない';
 if(!SCRIPT[language].test(q))return '言語';
 if(STATEMENT.test(q))return '言い切りの文';
 if(RATING.test(q))return '評価への誘導';
 if(PRAISE.test(q))return '褒める語';
 if(LEADING.test(q.replace(/もっと良かった/g,'')))return '良い方への誘導';
 if(EFFECT.test(q))return '効き目';
 const c=compact(q);
 if(ITEMS.some(w=>c.includes(w)))return '品名';
 if(used.some(u=>compact(u)===c))return '重複';
 return '';
}
// AIの返事を問いかけの配列にする。決まりから外れた問いは外し、残りが2問に足りなければ null。
export function parseQuestions(raw,language){
 let list;try{list=JSON.parse(String(raw).trim().replace(/^```(?:json)?\s*|\s*```$/g,''));}catch{return null;}
 if(!Array.isArray(list)||list.length<2||list.length>3)return null;
 const used=[];
 for(const q of list)if(!questionProblem(q,language,used))used.push(q);
 return used.length>=2?used:null;
}

export async function publicQuestions(req,res,complete,read=kvGet,allow=allowRequest,waitMs=6000){
 res.setHeader('Cache-Control','no-store');
 if(req.method!=='POST'||!sameOrigin(req))return res.status(403).json({error:'口コミページから操作してください'});
 const {locationId,angle,language='ja',qrToken=''}=req.body;
 const known=typeof locationId==='string'&&Object.hasOwn(publicStoreGroups,locationId);
 // 登録済みの店は業種をこちらで決める。ほかの店は画面が選んだ組を、決まった名前の中からだけ受け取る。
 const group=known?publicStoreGroups[locationId]:req.body.group;
 if(typeof locationId!=='string'||!/^[\w:-]{1,80}$/.test(locationId)||!Object.hasOwn(LANGUAGES,language)||!Object.hasOwn(hints.GROUPS,group)||!hints.GROUPS[group].includes(angle))return res.status(400).json({error:'選んだ内容を確認してください'});
 try{
  const survey=await read('survey_'+locationId);
  if(!known&&!survey){
   const managed=await read('managed_locations')||[];
   if(!managed.some(m=>String(m.locId||m.locationName||'').replace(/\//g,'_')===locationId))return res.status(400).json({error:'店舗を確認してください'});
  }
  if(survey?.qrEnabled===false||(survey?.qrToken&&survey.qrToken!==qrToken))return res.status(403).json({error:'このQRは現在ご利用いただけません'});
  if(!await allow(req,locationId))return res.status(429).json({error:'少し時間をおいてお試しください'});
 }catch{return res.status(503).json({error:'受付状況を確認できません'});}
 let timer,questions=null;
 try{
  const raw=await Promise.race([
   complete(questionPrompt(group,angle,language),{maxTokens:300,temperature:0.8,validateResponse:t=>!!parseQuestions(t,language)}),
   new Promise(r=>{timer=setTimeout(r,waitMs,'');})
  ]);
  questions=parseQuestions(raw,language);
 }catch{/* AIが止まっても決まった問いを返す */}finally{clearTimeout(timer);}
 return res.json(questions?{source:'ai',questions}:{source:'fixed',questions:fixedQuestions(angle,language)});
}
