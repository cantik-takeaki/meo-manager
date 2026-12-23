import test from 'node:test';
import assert from 'node:assert/strict';
import {looksLikeReply,asksChange,applyFix} from '../lib/review-naoshi.js';
import {confirmationAction} from '../lib/review-confirmation-runtime.js';
import {confirmationRevision} from '../lib/review-confirmation.js';
import {judgeMailReply,mailReplyAction} from '../lib/review-mail-reply.js';
import {signEmailAccess} from '../lib/review-confirmation-mail.js';
import {autoPublishable} from '../lib/review-autopublish.js';
const L='14391760168482892177',group='C'+'a'.repeat(32),H=3600e3;
const config={version:1,enabled:true,routes:[{storeId:L,channel:'line',to:group,verified:true,source:'x',verifiedAt:'2026-11-17T00:00:00Z'},{storeId:L,channel:'email',to:'shop@example.invalid',verified:true,source:'x',verifiedAt:'2026-11-17T00:00:00Z'}]};
const reply='この度はご来店いただきありがとうございます。\n\n麻婆豆腐の辛さを楽しんでいただけて何よりです。\n\nまたのお越しをお待ちしております。\n\n-四川料理 萬達-';
const fixed=reply.replace('楽しんで','気に入って');
function fx(o={}){
 const p={id:'abc1234567',sid:'locations_'+L,store:'四川料理 萬達',star:5,name:'架空',status:'pending',review:'麻婆豆腐の辛さが良かったです。',reply,reviewId:'fake',locationName:'accounts/1/locations/'+L,reviewUpdateTime:'t',createdAt:new Date(Date.now()-80*H).toISOString(),...o};
 const m=new Map([['rv_pending_'+p.id,p],['review_approve_secret','fx']]);let pub=0;const told=[];
 const deps={get:async k=>m.get(k)??null,set:async(k,v)=>m.set(k,v),cas:async(k,a,b)=>JSON.stringify(m.get(k)??null)===JSON.stringify(a)&&(m.set(k,b),true),config,central:{},excluded:()=>false,bubble:async()=>({}),publish:async()=>{pub++;return {status:'sent',text:'ok'}},notify:async t=>told.push(t)};
 const cur=()=>m.get('rv_pending_'+p.id);
 const line=async text=>{await confirmationAction({action:'decision',sourceType:'group',groupId:group,userId:'u',id:p.id,revision:confirmationRevision(cur()),decision:'edit'},deps);return confirmationAction({action:'text',sourceType:'group',groupId:group,userId:'u',text},deps);};
 const auto=(now=Date.now())=>autoPublishable(cur(),{now,alerted:new Set(['fake']),latestId:null});
 const mail=text=>mailReplyAction({access:signEmailAccess(cur(),config.routes[1],'fx'),from:'shop@example.invalid',text,messageId:'<'+text+'>'},deps);
 return {p,m,deps,cur,line,auto,mail,pub:()=>pub};
}
const body=(s,o={})=>({id:s.p.id,revision:confirmationRevision(s.cur()),reply:fixed,requestKey:'0123456789abcdef',dryRun:false,...o});
const ok={deliver:async p=>({sent:1,deliveredReviewIds:[p.reviewId]})};

test('指示の文は返信案に入れず、直し待ちにして自動の公開を止める',async()=>{
 for(const t of ['もう少し丁寧に','名前を入れないで','この一文を消して','좀 더 정중하게 써 주세요','请写得更礼貌一点']){const s=fx();assert.equal(s.auto(),'');await s.line(t);assert.equal(s.cur().reply,reply);assert.equal(s.cur().status,'fix_requested');assert.equal(s.cur().fixRequests[0].text,t);assert.equal(s.auto(),'承認待ちではない');}
});
test('替えの文は今までどおり差し替わり、3日を数え直す',async()=>{const s=fx();await s.line(fixed);assert.equal(s.cur().reply,fixed);assert.equal(s.cur().status,'pending');assert.equal(s.cur().replyBefore,reply);assert.equal(s.auto(),'3日たっていない');assert.equal(s.auto(Date.now()+73*H),'');});
test('「文を直す」を押しただけでも3日を数え直す',async()=>{const s=fx();await confirmationAction({action:'decision',sourceType:'group',groupId:group,userId:'u',id:s.p.id,revision:confirmationRevision(s.cur()),decision:'edit'},s.deps);assert.equal(s.auto(),'3日たっていない');});
test('承認と直しが混ざるメールは承認にしない',async()=>{for(const t of ['この内容でお願いします。ただ最後の一文は消してください','この文面で大丈夫ですが、店名を短くしてもらえますか','この内容でお願いします。最後の一文はいりません']){assert.equal(judgeMailReply(t),'unclear',t);const s=fx();await s.mail(t);assert.equal(s.pub(),0);assert.equal(s.cur().status,'fix_requested');}});
test('直しでないメールは状態を変えない',async()=>{const s=fx();await s.mail('年始は1月4日から営業致します。');assert.equal(s.cur().status,'pending');});
test('直し待ちのカードも店が承認できる',async()=>{const s=fx();await s.line('もう少し丁寧に');await confirmationAction({action:'decision',sourceType:'group',groupId:group,userId:'u',id:s.p.id,revision:confirmationRevision(s.cur()),decision:'ok'},s.deps);assert.equal(s.pub(),1);});
test('dryRun は何も変えない',async()=>{const s=fx(),b=JSON.stringify(s.cur());const r=await applyFix(body(s,{dryRun:undefined}),{...s.deps,deliver:async()=>{throw Error('禁止')}});assert.equal(r.ok,true);assert.equal(JSON.stringify(s.cur()),b);});
test('差し替えて送り直し、Googleへは送らない',async()=>{const s=fx();await s.line('もう少し丁寧に');const r=await applyFix(body(s),{...s.deps,...ok});assert.equal(r.ok,true,r.error);assert.equal(s.cur().reply,fixed);assert.equal(s.cur().status,'pending');assert.equal(s.cur().fixRequests[0].done,true);assert.equal(s.auto(),'3日たっていない');assert.equal(s.pub(),0);
 assert.match((await applyFix(body(s),{...s.deps,...ok})).error,/扱い済み/);});
test('店へ届かなければ元の案へ戻して直し待ちで止める',async()=>{const s=fx();const r=await applyFix(body(s),{...s.deps,deliver:async()=>({sent:0,failed:[['店','届かない']]})});assert.equal(r.ok,false);assert.equal(s.cur().reply,reply);assert.equal(s.cur().status,'fix_requested');});
test('止める：星2・禅・古い版・検査に落ちる文・3回目・処理済み',async()=>{
 const t=async(o,b,re)=>{const s=fx(o);const r=await applyFix(body(s,b),{...s.deps,deliver:async()=>{throw Error('禁止')}});assert.equal(r.ok,false);assert.match(r.error,re);};
 await t({star:2},{},/星3以下/);await t({sid:'locations_3635533343268879986'},{},/返信しない店/);await t({},{revision:'0'.repeat(16)},/変わって/);await t({},{reply:'もう少し丁寧に'},/不合格/);
 await t({autoFixes:[{requestKey:'a',delivered:true},{requestKey:'b',delivered:true}]},{},/回数/);await t({status:'sent'},{},/処理済み/);
});
test('返信そのものの見分け',()=>{assert.equal(looksLikeReply(fixed,reply),true);assert.equal(looksLikeReply('ご来店ありがとうございますの後の文を消してください',reply),false);assert.equal(looksLikeReply('ありがとうございます',reply),false);assert.equal(asksChange('この内容で大丈夫です'),false);assert.equal(asksChange('お忙しいところ恐れ入りますが、返信してください'),false);});
