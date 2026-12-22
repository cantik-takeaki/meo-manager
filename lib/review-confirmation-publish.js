import {kvGet,kvSet} from '../api/_kv.js';
import {getAccessToken,getMasterToken} from '../api/_tokens.js';
import {unavailableCard} from '../api/_review_line.js';
import {findAffirm,findUnsupported,findEffectClaims,findRebuttal} from '../api/_review_safety.js';

// 2026-12-22 承認された返信が「Googleの口コミを取得できない」で止まった（12/16 馨屋・12/22 美名家）。
// 1件読みが通らないときは、別の鍵と一覧読みでも探す。読めなかった理由を必ず返し、記録に残す。
const GBP_ACCOUNT=process.env.GBP_ACCOUNT_NAME||'accounts/116728810088722937601';
const V4='https://mybusiness.googleapis.com/v4/';
export async function readLiveReview(base,reviewId,tokens,{request=fetch,wait=ms=>new Promise(r=>setTimeout(r,ms))}={}){
 const why=[],keys=[...new Set(tokens.filter(Boolean))];
 if(!keys.length)return {why:['Googleの鍵が無い']};
 for(let i=0;i<3;i++){
  const token=keys[i%keys.length];
  try{const r=await request(V4+base+'/reviews/'+encodeURIComponent(reviewId),{headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(6000)});
   if(r.ok)return {live:await r.json(),token,why};
   why.push('1件読み HTTP '+r.status);
  }catch(e){why.push('1件読み '+(e?.name||'通信失敗'));}
  if(i<2)await wait(1500);
 }
 for(const token of keys){
  try{const r=await request(V4+base+'/reviews?pageSize=50&orderBy=updateTime%20desc',{headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(7000)});
   if(!r.ok){why.push('一覧読み HTTP '+r.status);continue;}
   const live=((await r.json()).reviews||[]).find(v=>v.reviewId===reviewId);
   if(live)return {live,token,why};
   why.push('一覧に無い');
  }catch(e){why.push('一覧読み '+(e?.name||'通信失敗'));}
 }
 return {why};
}

export async function publishConfirmedReview(p){
 if(p.controlTest||!p.reviewId||!p.locationName)return {status:'blocked',text:'試験カードはGoogleへ送信できません。'};
 if(unavailableCard(p,await kvGet('meo_paused_stores')||[]))return {status:'blocked',text:'運用停止中の店舗のため送信しませんでした。'};
 const latest=await kvGet('rv_latest_'+p.reviewId);
 if(latest&&latest!==p.id)return {status:'superseded',text:'最新の返信案を確認してください。旧版は送信していません。'};
 const af=findAffirm(p.reply,p.review),un=findUnsupported(p.reply,p.review);
 const risks=[...af.affirm,...af.restated,...un.storeInfo,...un.visit,...findEffectClaims(p.reply),...findRebuttal(p.reply)];
 if(risks.length||!p.reply?.trim()||p.reply.length>4000)return {status:'blocked',text:'返信案に確認が必要な表現があるため公開を止めました。内容を見直してください。'};
 const managed=await kvGet('managed_locations')||[];
 const m=managed.find(m=>m.locationName===p.locationName);
 if(!m)return {status:'blocked',text:'契約店舗を照合できないため送信しませんでした。'};
 const base=/^locations\//.test(p.locationName)?GBP_ACCOUNT+'/'+p.locationName:p.locationName;
 const master=await getMasterToken(),own=m.storeId?await getAccessToken(m.storeId):null;
 const read=await readLiveReview(base,p.reviewId,[own,master]);
 // まだGoogleへ何も送っていないので、あとで自動で送り直してよい失敗（readFail）として返す。
 if(!read.live)return {status:'failed',readFail:read.why.join('・').slice(0,300),text:'承認を受け付けました。\nただいまGoogleにつながらないため、時間をおいて自動でもう一度お送りします。\n改めて押していただく必要はありません。'};
 const cur=read.live,url=V4+base+'/reviews/'+encodeURIComponent(p.reviewId);
 const headers={Authorization:'Bearer '+read.token,'Content-Type':'application/json'};
 if(!p.reviewUpdateTime||p.reviewUpdateTime!==(cur.updateTime||cur.createTime)||(cur.comment||'')!==(p.review||''))return {status:'skipped_changed',text:'口コミが更新されているため送信しませんでした。最新の原文で返信案を作り直します。'};
 if(cur.reviewReply?.comment)return {status:'skipped_replied',text:'Googleですでに返信済みでした。上書きはしていません。'};
 if(unavailableCard(p,await kvGet('meo_paused_stores')||[]))return {status:'blocked',text:'運用停止を確認したため送信しませんでした。'};
 const result=await fetch(url+'/reply',{method:'PUT',headers,body:JSON.stringify({comment:p.reply}),signal:AbortSignal.timeout(10000)});
 if(!result.ok)return {status:'needs_check',text:'Googleへの送信結果を確認する必要があります。重複を防ぐため自動再送は行いません。'};
 // Googleは受け付けた直後だと返信を見せないことがある（12/3〜12/5の4件が「確認が完了していない」のまま、実際は返信済みだった）。
 // 2秒おきに3回読み直し、それでも見えなければ「受け付け済み・表示待ち」として送信済みに数える（PUTが成功している）。
 let shown=false;
 for(let i=0;i<3&&!shown;i++){await new Promise(r=>setTimeout(r,2000));try{const v=await fetch(url,{headers,signal:AbortSignal.timeout(4000)});shown=v.ok&&(await v.json()).reviewReply?.comment===p.reply;}catch{}}
 const sent=new Set(await kvGet('review_reply_sent')||[]);sent.add(p.reviewId);await kvSet('review_reply_sent',[...sent].slice(-2000));
 const log=await kvGet('review_reply_log')||[];
 await kvSet('review_reply_log',[{at:new Date().toISOString(),store:p.store,reviewId:p.reviewId,reply:p.reply,via:'店舗別承認',shown},...log].slice(0,200));
 return {status:'sent',text:shown?`口コミへの返信が完了しました。\n${p.store}\nGoogleから返信を読み返し、承認された本文との一致を確認しました。`:`口コミへの返信をGoogleに送りました。\n${p.store}\nGoogleが受け付けました。表示まで数分かかることがあります。`};
}
