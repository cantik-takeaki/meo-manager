import test from 'node:test';import assert from 'node:assert/strict';import crypto from 'node:crypto';
function res(){return{statusCode:200,headers:{},setHeader(k,v){this.headers[k]=v;},getHeader(k){return this.headers[k];},status(n){this.statusCode=n;return this;},json(x){this.body=x;return this;},end(){return this;},send(x){this.body=x;return this;}};}
test('機械から店の登録内容を書き換える入口：管理中の店だけ・控えを残す',async()=>{
 const original=global.fetch,previous={...process.env};
 const kv={managed_locations:[{locationName:'accounts/1/locations/111',title:'テスト店'}],meo_paused_stores:[],master_gbp:{access_token:'live',expires_at:Date.now()+3600000,refresh_token:'r'}};
 const google=[];
 try{
  process.env.KV_REST_API_URL='https://kv.example.test';process.env.KV_REST_API_TOKEN=crypto.randomBytes(16).toString('hex');process.env.CRON_SECRET=crypto.randomBytes(24).toString('hex');
  delete process.env.ADMIN_USER;delete process.env.ADMIN_PASS;
  global.fetch=async(url,opt={})=>{const u=String(url);
   if(u.startsWith('https://kv.example.test/get/')){const v=kv[decodeURIComponent(u.slice(28))];return{ok:true,json:async()=>({result:v===undefined?null:JSON.stringify(v)})};}
   if(u.startsWith('https://kv.example.test')){const cmd=JSON.parse(opt.body||'[]');if(cmd[0]==='SET'){kv[cmd[1]]=JSON.parse(cmd[2]);return{ok:true,json:async()=>({result:'OK'})};}const v=kv[cmd[1]];return{ok:true,json:async()=>({result:v===undefined?null:JSON.stringify(v)})};}
   if(u.startsWith('https://mybusinessbusinessinformation.googleapis.com/')){google.push([opt.method||'GET',u,opt.body]);
    if((opt.method||'GET')==='GET')return{ok:true,json:async()=>(u.includes('/attributes')?{attributes:[]}:{title:'テスト店',categories:{primaryCategory:{name:'categories/gcid:massage'}},serviceItems:[{freeFormServiceItem:{label:{displayName:'古い'}}}]})};
    return{ok:true,json:async()=>({serviceItems:[1,2],attributes:[]})};}
   throw new Error('呼んではいけない先 '+u);};
  const h=(await import('../api/admin.js')).default;const headers={authorization:'Bearer '+process.env.CRON_SECRET,host:'localhost'};
  const call=async body=>{const r=res();await h({method:'PATCH',query:{action:'gbp-info-update'},headers,body},r);return r;};
  assert.equal((await call({location:'locations/999',serviceItems:[{name:'a',price:1}]})).statusCode,404,'管理外の店は書けない');
  assert.equal((await call({location:'locations/111',attributes:{url_phone:'https://x.test'}})).statusCode,400,'URL以外の属性は書けない');
  assert.equal((await call({location:'locations/111',serviceItems:[{name:'温熱\u{1F60A}',price:1}]})).statusCode,400,'絵文字は止める');
  const dry=await call({location:'locations/111',serviceItems:[{name:'温熱  60分',description:'説明の1文。\n次の文。',price:7990}],dryRun:true});
  assert.equal(dry.statusCode,200);assert.equal(dry.body.body.serviceItems[0].price.units,'7990');assert.equal(dry.body.body.serviceItems[0].freeFormServiceItem.label.description,'説明の1文。次の文。');assert.equal(dry.body.body.serviceItems[0].freeFormServiceItem.label.displayName,'温熱 60分');assert.equal(dry.body.body.serviceItems[0].freeFormServiceItem.category,'categories/gcid:massage');
  const st=await call({location:'locations/111',serviceItems:[{serviceTypeId:'job_type_id:ear_cleaning'},{name:'耳かき 30分',category:'categories/gcid:massage',price:3680}],dryRun:true});
  assert.equal(st.statusCode,200);assert.equal(st.body.body.serviceItems[0].structuredServiceItem.serviceTypeId,'job_type_id:ear_cleaning','既定のサービスをそのまま保つ');assert.equal(st.body.body.serviceItems[1].freeFormServiceItem.category,'categories/gcid:massage','項目ごとの業種を保つ');
  assert.equal((await call({location:'locations/111',serviceItems:[{name:'a',category:'categories/gcid:restaurant'}],dryRun:true})).statusCode,400,'店に無い業種は止める');
  assert.equal((await call({location:'locations/111',serviceItems:[{serviceTypeId:'x y'}],dryRun:true})).statusCode,400,'既定のサービスの番号の形を確かめる');
  assert.equal(google.filter(g=>g[0]==='PATCH').length,0,'試しでは書かない');
  const ok=await call({location:'locations/111',serviceItems:[{name:'温熱 60分',price:7990}],attributes:{url_appointment:'https://beauty.example.test/'}});
  assert.equal(ok.statusCode,200);assert.equal(google.filter(g=>g[0]==='PATCH').length,2);
  assert.equal(kv.gbp_info_change_log[kv.gbp_info_change_log.length-1].kind,'変更前','書く前の控えが残る');
  const r=res();await h({method:'PATCH',query:{action:'gbp-info-update'},headers:{host:'localhost'},body:{location:'locations/111'}},r);assert.equal(r.statusCode,401,'合言葉なしは通らない');
 }finally{global.fetch=original;for(const k of ['KV_REST_API_URL','KV_REST_API_TOKEN','CRON_SECRET','ADMIN_USER','ADMIN_PASS'])if(previous[k]===undefined)delete process.env[k];else process.env[k]=previous[k];}
});
