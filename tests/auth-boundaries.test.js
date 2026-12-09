import test from 'node:test';import assert from 'node:assert/strict';import crypto from 'node:crypto';
import {validMetaSignature} from '../lib/request-body.js';
function res(){return{statusCode:200,headers:{},setHeader(k,v){this.headers[k]=v;},getHeader(k){return this.headers[k];},status(n){this.statusCode=n;return this;},json(x){this.body=x;return this;},end(){return this;},send(x){this.body=x;return this;}};}
test('偽装Cookieと店舗ID指定で既存の管理APIへ入れない',async()=>{
 const orig=global.fetch;process.env.KV_REST_API_URL='https://kv.example.test';process.env.KV_REST_API_TOKEN=crypto.randomBytes(16).toString('hex');delete process.env.ADMIN_USER;delete process.env.ADMIN_PASS;
 global.fetch=async url=>{assert.equal(String(url).startsWith('https://kv.example.test'),true,'外部Google API等は呼ばない');return {ok:true,json:async()=>({result:null})};};
 try{for(const f of ['admin','locations','reviews','store-settings','generate-content','posts']){
  const h=(await import('../api/'+f+'.js')).default;const response=res();const request={method:f==='generate-content'?'POST':'GET',query:{action:'managed',storeId:'other-store',locationName:'locations/other'},headers:{cookie:'pw_session=forged;access_token=forged',host:'localhost'},body:{locationId:'other-store',type:'post'}};await h(request,response);assert.equal(response.statusCode,401,f);
 }}finally{global.fetch=orig;delete process.env.KV_REST_API_URL;delete process.env.KV_REST_API_TOKEN;}
});
test('署名なしの旧顧客Cookieを拒否',async()=>{const h=(await import('../lib/http-client.js')).default;const response=res();const forged=Buffer.from(JSON.stringify({storeId:'other',exp:Date.now()+60000})).toString('base64');await h({method:'GET',query:{action:'report',storeId:'other'},headers:{cookie:'client_session='+forged,host:'localhost'}},response);assert.equal(response.statusCode,401);});
test('外部連携の開始とコールバックは未認証で通らない',async()=>{for(const name of ['login','callback']){const h=(await import('../api/auth/'+name+'.js')).default;const response=res();await h({method:'GET',query:{code:'fake',state:'store:other'},headers:{cookie:'pw_session=fake',host:'localhost'}},response);assert.equal(response.statusCode,401);}});
test('Meta受信署名は原文一致のみ受け入れる',()=>{const secret=crypto.randomBytes(32).toString('hex'),raw=Buffer.from('{"entry":[]}'),sig='sha256='+crypto.createHmac('sha256',secret).update(raw).digest('hex');assert.equal(validMetaSignature(raw,sig,secret),true);assert.equal(validMetaSignature(Buffer.from('{}'),sig,secret),false);assert.equal(validMetaSignature(raw,undefined,secret),false);assert.equal(validMetaSignature(raw,sig,''),false);});

test('Webhookは原文署名を検証してから受理し解析済み本文を拒否',async()=>{const h=(await import('../api/posts.js')).default,raw=Buffer.from('{"entry":[]}'),secret=crypto.randomBytes(32).toString('hex');process.env.IG_APP_SECRET=secret;try{for(const valid of [true,false]){const response=res();await h({method:'POST',query:{action:'webhook'},headers:{'x-hub-signature-256':valid?'sha256='+crypto.createHmac('sha256',secret).update(raw).digest('hex'):'invalid'},body:raw},response);assert.equal(response.statusCode,valid?200:403);}const response=res();await h({method:'POST',query:{action:'webhook'},headers:{},body:{entry:[]}},response);assert.equal(response.statusCode,400);}finally{delete process.env.IG_APP_SECRET;}});

test('認証保存先の障害時は環境変数の旧認証へ戻らない',async()=>{const original=global.fetch,previous={...process.env};try{process.env.KV_REST_API_URL='https://kv.example.test';process.env.KV_REST_API_TOKEN=crypto.randomBytes(16).toString('hex');process.env.ADMIN_USER='operator@example.test';process.env.ADMIN_PASS=crypto.randomBytes(18).toString('hex');delete process.env.ADMIN_RESET;global.fetch=async()=>({ok:false,json:async()=>({error:'unavailable'})});const {getCred}=await import('../api/_session.js');await assert.rejects(getCred);const response=res(),h=(await import('../api/locations.js')).default;await h({method:'GET',query:{},headers:{host:'localhost',cookie:'pw_session=fake'}},response);assert.equal(response.statusCode,503);}finally{global.fetch=original;for(const k of ['KV_REST_API_URL','KV_REST_API_TOKEN','ADMIN_USER','ADMIN_PASS','ADMIN_RESET'])if(previous[k]===undefined)delete process.env[k];else process.env[k]=previous[k];}});

test('posts.jsの機械認証はactionの無い投稿経路だけに効く',async()=>{
 const original=global.fetch,previous={...process.env};
 try{
  process.env.KV_REST_API_URL='https://kv.example.test';
  process.env.KV_REST_API_TOKEN=crypto.randomBytes(16).toString('hex');
  process.env.CRON_SECRET=crypto.randomBytes(24).toString('hex');
  delete process.env.ADMIN_USER;delete process.env.ADMIN_PASS;
  const master={access_token:'live-access',expires_at:Date.now()+3600000,refresh_token:'stub-refresh',email:'owner@example.test'};
  global.fetch=async url=>{
   const u=String(url);
   if(u.startsWith('https://kv.example.test'))return{ok:true,json:async()=>({result:JSON.stringify(master)})};
   if(u.startsWith('https://mybusiness.googleapis.com/'))return{ok:true,status:200,json:async()=>({localPosts:[]})};
   throw new Error('呼んではいけない先 '+u);
  };
  const h=(await import('../api/posts.js')).default;
  const headers={authorization:'Bearer '+process.env.CRON_SECRET,host:'localhost'};
  const allowed=res();
  await h({method:'GET',query:{locationName:'accounts/1/locations/2'},headers},allowed);
  assert.equal(allowed.statusCode,200,'actionの無い経路は機械で通る');
  const blocked=res();
  await h({method:'GET',query:{action:'drafts',locationName:'accounts/1/locations/2'},headers},blocked);
  assert.equal(blocked.statusCode,401,'サブアクションは機械では通らない');
  const noKey=res();
  await h({method:'GET',query:{locationName:'accounts/1/locations/2'},headers:{authorization:'Bearer wrong-value',host:'localhost'}},noKey);
  assert.equal(noKey.statusCode,401,'鍵が違えば通らない');
 }finally{
  global.fetch=original;
  for(const k of ['KV_REST_API_URL','KV_REST_API_TOKEN','CRON_SECRET','ADMIN_USER','ADMIN_PASS'])
   if(previous[k]===undefined)delete process.env[k];else process.env[k]=previous[k];
 }
});

test('既存のGoogle投稿の書き換えと削除は機械で通り、ほかの店の投稿は通らない',async()=>{
 const original=global.fetch,previous={...process.env};
 try{
  process.env.KV_REST_API_URL='https://kv.example.test';
  process.env.KV_REST_API_TOKEN=crypto.randomBytes(16).toString('hex');
  process.env.CRON_SECRET=crypto.randomBytes(24).toString('hex');
  delete process.env.ADMIN_USER;delete process.env.ADMIN_PASS;
  const master={access_token:'live-access',expires_at:Date.now()+3600000,refresh_token:'stub-refresh',email:'owner@example.test'};
  const calls=[];
  global.fetch=async(url,opt={})=>{
   const u=String(url);
   if(u.startsWith('https://kv.example.test'))return{ok:true,json:async()=>({result:JSON.stringify(master)})};
   if(u.startsWith('https://mybusiness.googleapis.com/')){calls.push({u,opt});return{ok:true,status:200,json:async()=>({name:'p',state:'LIVE'})};}
   throw new Error('呼んではいけない先 '+u);
  };
  const h=(await import('../api/posts.js')).default;
  const headers={authorization:'Bearer '+process.env.CRON_SECRET,host:'localhost'};
  const q={action:'gbp-localpost',locationName:'accounts/1/locations/2',postName:'accounts/1/locations/2/localPosts/3'};
  const ok=res();
  await h({method:'PATCH',query:q,headers,body:{mediaUrl:'https://example.test/a.png'}},ok);
  assert.equal(ok.statusCode,200,'書き換えは機械で通る');
  assert.equal(calls.length,1);
  assert.equal(calls[0].opt.method,'PATCH');
  assert.ok(calls[0].u.endsWith('/v4/accounts/1/locations/2/localPosts/3?updateMask=media'));
  assert.deepEqual(JSON.parse(calls[0].opt.body),{media:[{mediaFormat:'PHOTO',sourceUrl:'https://example.test/a.png'}]});
  const other=res();
  await h({method:'PATCH',query:{...q,postName:'accounts/1/locations/9/localPosts/3'},headers,body:{summary:'x'}},other);
  assert.equal(other.statusCode,400,'ほかの店の投稿は書き換えない');
  const empty=res();
  await h({method:'PATCH',query:q,headers,body:{}},empty);
  assert.equal(empty.statusCode,400,'項目が無ければ書き換えない');
  const http=res();
  await h({method:'PATCH',query:q,headers,body:{mediaUrl:'http://example.test/a.png'}},http);
  assert.equal(http.statusCode,400,'httpの写真は受けない');
  assert.equal(calls.length,1,'弾いた要求はGoogleへ届かない');
  const delOther=res();
  await h({method:'DELETE',query:{...q,postName:'accounts/1/locations/9/localPosts/3'},headers,body:{}},delOther);
  assert.equal(delOther.statusCode,400,'ほかの店の投稿は消さない');
  assert.equal(calls.length,1,'弾いた削除はGoogleへ届かない');
  const del=res();
  await h({method:'DELETE',query:q,headers,body:{}},del);
  assert.equal(del.statusCode,200,'削除は機械で通る');
  assert.equal(calls.length,2);
  assert.equal(calls[1].opt.method,'DELETE');
  assert.ok(calls[1].u.endsWith('/v4/accounts/1/locations/2/localPosts/3'));
  const anon=res();
  await h({method:'DELETE',query:q,headers:{host:'localhost'},body:{}},anon);
  assert.equal(anon.statusCode,401,'合言葉なしの削除は通らない');
 }finally{global.fetch=original;for(const k of Object.keys(process.env))if(!(k in previous))delete process.env[k];Object.assign(process.env,previous);}
});
