import test from 'node:test';
import assert from 'node:assert/strict';
import {judgeMailReply,mailReplyAction} from '../lib/review-mail-reply.js';
import {signEmailAccess} from '../lib/review-confirmation-mail.js';
const route={channel:'email',verified:true,storeId:'123',to:'shop@example.invalid'};
function setup(){
 let p={id:'123456789a',controlTest:true,demoStoreId:'123',store:'試験用',star:5,name:'試験',review:'丁寧でした。',reply:'ご来店ありがとうございます。',status:'pending'};
 const kv={},told=[],secret='fixture';
 const deps={config:{enabled:true,routes:[route]},get:async k=>k==='review_approve_secret'?secret:k.startsWith('rv_pending_')?p:kv[k],set:async(k,v)=>{kv[k]=v},cas:async(k,old,next)=>{p=next;return true},excluded:()=>false,bubble:async()=>({}),publish:async()=>{throw Error('Googleは禁止')},notify:async t=>{told.push(t)}};
 const call=(text,o={})=>mailReplyAction({access:o.access??signEmailAccess(p,route,secret),from:o.from??'Shop@Example.invalid',text,messageId:o.mid??'<m1@x>'},deps);
 return {call,told,get:()=>p,secret,setP:v=>{p=v}};
}
test('承認の言葉を判定する',()=>{
 for(const t of ['お世話になります。返信して良い。よろしくお願いします。星野より。','返信してよいです','この内容で大丈夫です','OKです','承認します','問題ありません'])assert.equal(judgeMailReply(t),'ok',t);
 for(const t of ['','修正してください','2行目を直してほしいです','少し待ってください','送らないでください','この内容で大丈夫ですが一部変更したい','よろしくお願いします','了解です'])assert.equal(judgeMailReply(t),'unclear',t);
});
test('照合済みの差出人の承認の返事は承認として扱う（試験カードはGoogleに送らない）',async()=>{const s=setup(),r=await s.call('返信して良い。よろしくお願いします。');assert.equal(r.status,'approved');assert.equal(s.get().status,'demo_approved');assert.equal(s.told.length,1);});
test('同じメールを2回渡しても1回しか処理しない',async()=>{const s=setup();await s.call('返信して良い');const r=await s.call('返信して良い');assert.equal(r.duplicate,true);assert.equal(s.told.length,1);});
test('差出人が確認先と違えば承認しない',async()=>{const s=setup(),r=await s.call('返信して良い',{from:'other@example.invalid'});assert.equal(r.status,'from_mismatch');assert.equal(s.get().status,'pending');assert.match(s.told[0],/差出人/);});
test('修正の返事は承認せず社内へ知らせる',async()=>{const s=setup(),r=await s.call('2行目を直してください');assert.equal(r.status,'unclear');assert.equal(s.get().status,'fix_requested');assert.match(s.told[0],/承認とは判断できない/);});
test('署名の壊れたリンクは承認しない',async()=>{const s=setup(),r=await s.call('返信して良い',{access:'abc.def'});assert.equal(r.status,'invalid');assert.equal(s.get().status,'pending');});
test('送った後に返信案が変わっていたら承認しない',async()=>{const s=setup(),old=signEmailAccess(s.get(),route,s.secret);s.setP({...s.get(),reply:'別の返信案です。'});const r=await s.call('返信して良い',{access:old});assert.equal(r.status,'stale');});
import {emailConfirmationPage} from '../lib/review-confirmation-email-page.js';
test('ブラウザがCRLFで送った直していない返信案は承認できる',async()=>{
 const route2={channel:'email',verified:true,storeId:'123',to:'shop@example.invalid'};let p={id:'123456789b',controlTest:true,demoStoreId:'123',store:'試験用',star:5,name:'試験',review:'良い',reply:'ありがとうございます。\n\nまたお待ちしております。',status:'pending'};
 const deps={config:{enabled:true,routes:[route2]},get:async k=>k==='review_approve_secret'?'fx':p,set:async()=>{},cas:async(k,o,n)=>{p=n;return true},excluded:()=>false,bubble:async()=>({}),publish:async()=>{throw Error('禁止')}};
 let status=200;await emailConfirmationPage({method:'POST',query:{access:signEmailAccess(p,route2,'fx')},body:{confirm:'yes',decision:'ok',reply:p.reply.replace(/\n/g,'\r\n')},headers:{origin:'https://meo.cantik.co.jp'}},{setHeader(){},status(v){status=v;return this},send(){return this},end(){}},deps);
 assert.equal(status,200);assert.equal(p.status,'demo_approved');
});
