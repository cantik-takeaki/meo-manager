import test from 'node:test';
import assert from 'node:assert/strict';
import {confirmationPlan,validateConfirmationRoutes} from '../lib/review-confirmation.js';
import {deliverConfirmations} from '../lib/review-confirmation-delivery.js';
import {signEmailAccess,verifyEmailAccess} from '../lib/review-confirmation-mail.js';

const group='C'+'a'.repeat(32);
const at='2026-12-01T00:00:00Z';
const both={version:1,enabled:true,routes:[
 {storeId:'123',channel:'line',to:group,source:'確認台帳',verified:true,verifiedAt:at},
 {storeId:'123',channel:'email',to:'store@example.com',source:'店舗返信',verified:true,verifiedAt:at},
 {storeId:'456',channel:'email',to:'only@example.com',source:'店舗返信',verified:true,verifiedAt:at}]};
const record=(id,sid)=>({id,reviewId:'review-'+id,sid:'locations_'+sid,status:'pending',store:'確認用店舗'+sid,name:'投稿者',star:5,review:'丁寧でした。',reply:'ありがとうございます。\n\n-確認用店舗-'});

test('1店にLINEとメールを1つずつ登録でき、同じ経路の重複は弾く',()=>{
 assert.doesNotThrow(()=>validateConfirmationRoutes(both));
 assert.throws(()=>validateConfirmationRoutes({...both,routes:[...both.routes,both.routes[1]]}));
});

test('LINEとメールの両方がある店は2通の計画を作る',()=>{
 const plans=confirmationPlan([record('aaaaaaaaaa','123')],both);
 assert.deepEqual(plans.map(p=>p.channel).sort(),['email','line']);
});

test('メールの計画は確認済みの印を持ち、署名で止まらない（2026-11-25〜12-01の全件停止の再発防止）',()=>{
 const [plan]=confirmationPlan([record('bbbbbbbbbb','456')],both);
 assert.equal(plan.verified,true);
 const token=signEmailAccess(plan.record,plan,'test-secret');
 assert.ok(verifyEmailAccess(token,'test-secret'));
});

test('両方届いたときだけ送信済みにし、片方が落ちたら送信済みにしない',async()=>{
 const store=new Map();
 const deps={get:async k=>store.get(k)??null,cas:async(k,o,n)=>{store.set(k,n);return true;},excluded:()=>false,
  line:async()=>({accepted:true}),email:async()=>({accepted:false,reason:'失敗'})};
 const r1=await deliverConfirmations([record('cccccccccc','123')],both,deps);
 assert.equal(r1.sent,1);assert.deepEqual(r1.deliveredReviewIds,[]);
 const store2=new Map();
 const r2=await deliverConfirmations([record('dddddddddd','123')],both,{...deps,get:async k=>store2.get(k)??null,cas:async(k,o,n)=>{store2.set(k,n);return true;},email:async()=>({accepted:true})});
 assert.equal(r2.sent,2);assert.deepEqual(r2.deliveredReviewIds,['review-dddddddddd']);
});
