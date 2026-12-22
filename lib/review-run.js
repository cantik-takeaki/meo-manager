import { formatOwnerReply } from './review-format.js';
import { randomUUID } from 'node:crypto';
import { acquireReviewLock, releaseReviewLock, kvGet, kvSet } from '../api/_kv.js';
import { getMasterToken, getAccessToken } from '../api/_tokens.js';
import { unavailableCard, pushReviewAlerts } from '../api/_review_line.js';
import { llmComplete, llmLastError } from '../api/generate-content.js';
import { propose, reviewStars, since, slots, isComplaint, starOnly } from './review-routing.js';
import { checkReply, fallbackLine, storeTemplate } from './review-template.js';
// 当社の人（口コミを書いても店へ承認を頼まない）。2026-12-10 社長指摘。
export const OWN_STAFF = ['東海林武朗', '金指昂飛'];

function lid(m){return String(m.locationName||m.locId||'').match(/locations[\/_](\d+)/)?.[1]||'';}
function expired(m){return unavailableCard(m)||/羊大厨|麻辣王酒場/.test(m.title||'');}
// 2026-12-10 名簿の番号が locations/… だけで accounts/… の前半が抜けた行（YRCレンタカー）があり、口コミの取得が404になっていた。
// 管理中の店はすべて同じアカウントなので、前半が無いときだけ補う。名簿を作り直す操作は storeId を落とすため使わない。
const GBP_ACCOUNT=process.env.GBP_ACCOUNT_NAME||'accounts/116728810088722937601';
function fullPath(path){return /^locations\//.test(String(path))?GBP_ACCOUNT+'/'+path:path;}
async function google(path,token,options={}) {
  const res=await fetch('https://mybusiness.googleapis.com/v4/'+fullPath(path),{...options,signal:AbortSignal.timeout(7000),headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'}});
  if(!res.ok) throw new Error('Google HTTP '+res.status);
  return res.json();
}
async function generate(rv,past,limit=15000){
  let timer;
  try{return await Promise.race([propose(rv,past,llmComplete),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('生成タイムアウト')),limit)})]);}
  finally{clearTimeout(timer);}
}
export async function reviewInventory(req,res) {
  const managed = (await kvGet('managed_locations') || []).filter(m=>m.locationName && lid(m) && !unavailableCard(m));
  const stores = [...new Map(managed.map(m=>[lid(m),m])).values()];
  const paused = new Set((await kvGet('meo_paused_stores')||[]).map(x=>String(x.lid)));
  if (!req.query.store) return res.json({mode:await kvGet('review_autoreply_mode')||'draft', stores:stores.map(m=>({id:lid(m),name:m.title,paused:paused.has(lid(m)),expired:expired(m)}))});
  const m = stores.find(m=>lid(m)===req.query.store);
  if(!m) return res.status(404).json({error:'登録店舗が見つかりません'});
  const token = (m.storeId && await getAccessToken(m.storeId)) || await getMasterToken();
  const params = new URLSearchParams({pageSize:'50',orderBy:'updateTime desc'});
  if(req.query.cursor) params.set('pageToken',req.query.cursor);
  const page=await google(m.locationName+'/reviews?'+params,token);
  return res.json({total:page.totalReviewCount,next:page.nextPageToken||'',rows:(page.reviews||[]).map(rv=>({id:rv.reviewId,date:rv.createTime,star:reviewStars(rv),replied:!!rv.reviewReply?.comment?.trim(),...(req.query.comments==='1' && !rv.reviewReply?.comment?.trim() ? {comment:rv.comment || ''} : {}),...(req.query.replies==='1' ? {name:rv.reviewer?.displayName||'',comment:rv.comment||'',reply:rv.reviewReply?.comment||'',replyAt:rv.reviewReply?.updateTime||''} : {})}))});
}

export async function previewReview(req,res) {
  const b=req.body||{};
  const m=(await kvGet('managed_locations')||[]).find(m=>lid(m)===b.store);
  if(!m || unavailableCard(m) || typeof b.reply!=='string' || b.reply.length>1000 || !b.reviewId) return res.status(400).json({error:'店舗・口コミ・返信案を指定してください'});
  const token=(m.storeId && await getAccessToken(m.storeId)) || await getMasterToken();
  const rv=await google(m.locationName+'/reviews/'+encodeURIComponent(b.reviewId),token);
  if(rv.reviewReply?.comment || !rv.comment)return res.status(409).json({error:'返信済みまたは本文のない口コミです'});
  const {sendReviewPreview}=await import('../api/_review_line.js');
  const actionable = b.cardType === 'approval';
  return res.json(await sendReviewPreview({sid:String(m.locId||m.locationName).replace(/\//g,'_'),locationName:m.locationName,reviewUpdateTime:rv.updateTime||rv.createTime,store:m.title,reviewId:rv.reviewId,review:rv.comment,star:reviewStars(rv),name:rv.reviewer?.displayName,reply:b.reply,date:rv.createTime?.slice(0,10)},actionable?'approval-v1':'confirmation-v1',actionable,b.inspectOnly===true));
}

export async function runReviews(req,res) {
  const slot=Number(req.query.slot??new Date().getUTCHours());
  if(!Number.isInteger(slot)||slot<0||slot>=slots)return res.status(400).json({error:'実行枠が無効です'});
  const stores=(await kvGet('managed_locations')||[]).filter(m=>m.locationName&&lid(m)).sort((a,b)=>lid(a).localeCompare(lid(b)));
  const active=[...new Map(stores.map(m=>[lid(m),m])).values()].filter(m=>!expired(m));
  // 2026-12-01 毎時全店を見る（1店1日1回だと、巡回の直後に来た口コミが丸1日遅れた）。
  // 時間切れで見られなかった店が毎回同じにならないよう、始める店を回ごとにずらす。
  const start=active.length?slot%active.length:0;
  const batch=[...active.slice(start),...active.slice(0,start)];
  const confirmationEnabled=(await kvGet('review_confirmation_routes'))?.enabled===true;
  const configuredMode=await kvGet('review_autoreply_mode')||'draft';
  const mode=confirmationEnabled&&configuredMode!=='off'?'draft':configuredMode;
  const summary={at:new Date().toISOString(),slot,mode,stores:batch.map(m=>m.title),checked:0,sent:0,drafted:0,skipped:0,failed:[],paused:[],deferred:0};
  if(req.query.inspect==='1')return res.json({mode,slot,stores:summary.stores,last:await kvGet('review_slot_'+slot)});
  if(mode==='off'||(req.query.draftOnly==='1'&&mode!=='draft'))return res.json({...summary,disabled:true});
  const owner=randomUUID();
  if(!await acquireReviewLock(owner))return res.status(409).json({error:'別の口コミ点検が実行中です'});
  const deadline=Date.now()+40000;
  try {
    const paused=new Set((await kvGet('meo_paused_stores')||[]).map(p=>String(p.lid)));
    const alerted=new Set(await kvGet('review_line_alerted')||[]);
    const companies=await kvGet('store_company')||{};
    const queue=[];
    const sentPreviously=new Set(await kvGet('review_reply_sent')||[]);
    // 2026-12-10 社長「俺が先に口コミに返信した」：当社の人が書いた口コミは店へ承認を頼まない。名前はKVで足せる。
    const ownStaff=new Set([...OWN_STAFF,...((await kvGet('review_own_staff'))||[])].map(n=>String(n).replace(/[\s　]/g,'')));
    const tokens={};
    for(const m of batch){
      if(paused.has(lid(m))){summary.paused.push(m.title);continue}
      if(Date.now()>deadline-15000){summary.deferred++;continue}
      const sid=String(m.locId||m.locationName).replace(/\//g,'_');
      try{
        const token=(m.storeId&&await getAccessToken(m.storeId))||await getMasterToken();
        if(!token)throw new Error('Google連携が利用できません');
        tokens[m.locationName]=token;
        const key='review_draft_'+sid, drafts=await kvGet(key)||[];
        const rvList=[];let next='';
        do{
          const data=await google(m.locationName+'/reviews?'+new URLSearchParams({pageSize:'50',orderBy:'updateTime desc',...(next?{pageToken:next}:{})}),token);
          const page=data.reviews||[];rvList.push(...page);
          next=page.length&&Date.parse(page.at(-1).updateTime||page.at(-1).createTime)>=since?data.nextPageToken:'';
        }while(next&&Date.now()<deadline-18000);
        // 2026-12-15 まだ出していない同じ店の新しい返信案も「直近の返信」に入れる（同じ回に同じような案が並ばないように）。結びの偏りは直近20件で数える（12/14）
        const past=[...drafts.filter(x=>x.reply&&x.reviewUpdateTime).slice(0,4).map(x=>x.reply),...rvList.filter(rv=>rv.reviewReply?.comment).slice(0,20).map(rv=>rv.reviewReply.comment)];
        for(const rv of rvList) {
          if(rv.reviewReply||sentPreviously.has(rv.reviewId))continue;
          const existing=drafts.find(x=>x.reviewId===rv.reviewId);
          // 2026-12-15 10/19より前の口コミでも、返信案が古い形のまま残っている物は作り直して店へ送る（社長「口コミも返信できるようにして」）。
          // 作り直しの知らせは店の営業中の時間（日本時間9〜20時）だけに送る。夜中に古い口コミのカードを届けない。
          const jstHour=(new Date().getUTCHours()+9)%24;
          const remake=existing?.reply&&!existing.reviewUpdateTime&&!existing.own;
          if(remake&&(jstHour<9||jstHour>=20)){summary.skipped++;continue}
          if(Date.parse(rv.updateTime||rv.createTime)<since&&!remake)continue;
          // 作り直しは1回の実行で15件まで（時間切れを避ける。残りは次の回）
          if(remake&&(summary.remade=(summary.remade||0)+1)>15)continue;
          // 2026-12-15 12/10より前の形の下書き（口コミの更新時刻が無い）は店へ届いていない。今の型で作り直して店へ送る。
          if(existing?.own || alerted.has(rv.reviewId) || (existing?.reply && existing.reviewUpdateTime)){summary.skipped++;continue}
          if(ownStaff.has(String(rv.reviewer?.displayName||'').replace(/[\s　]/g,''))){
            const rec={reviewId:rv.reviewId,star:reviewStars(rv),name:rv.reviewer?.displayName||'',review:rv.comment||'',reply:'',own:true,reason:'当社の人の口コミ（店へ送らない）',at:new Date().toISOString(),reviewUpdateTime:rv.updateTime||rv.createTime};
            if(existing)Object.assign(existing,rec);else drafts.unshift(rec);
            await kvSet(key,drafts);(summary.ownStaff||=[]).push([m.title,rec.name]);continue;
          }
          if(Date.now()>deadline-12000){summary.deferred++;continue}
          summary.checked++;
          let proposal;
          // 2026-12-07 型の改訂：星・本文の有無・口コミに合わせた締めを型に渡す。要望の混ざる星4〜5は不満の型にせず、良かった点＋短い受け止めの2行にする。
          const star=reviewStars(rv), hasBody=Boolean(String(rv.comment||'').trim());
          const cmpl=isComplaint(rv)&&star<=3;
          const fo=(extra={})=>({locationId:lid(m),reviewId:rv.reviewId,star,hasBody,past,...extra});
          const ck=text=>checkReply(text,{locationId:lid(m),storeName:m.title,past,star,review:rv.comment||'',hasBody});
          try { proposal=await generate(rv,past,Math.max(12000,Math.min(25000,deadline+6000-Date.now()))); proposal.reply=formatOwnerReply(proposal.reply,m.title,rv.comment,fo({complaint:cmpl,closing:proposal.closing||''})); }
          catch (e) { proposal={reply:'',approved:false,reason:String(e.message||e).slice(0,80)}; }
          // 何回も確かめる：AIの案→言い換え→AIの再判定（propose内）→型の検査。型の検査に落ちたら、必ず通る型の一言に差し替えてもう一度検査する。
          let templateNg=proposal.reply?ck(proposal.reply):[];
          const diag={AI:String(proposal.reason||''),案:String(proposal.reply||'').slice(0,160),検査:templateNg.slice(0,4),失敗:proposal.reply?'':llmLastError().slice(0,400)}; // 2026-12-16 先送りの理由を社内の記録に残す（店へは出さない）
          if(templateNg.length&&!isComplaint(rv)){
            const alt=formatOwnerReply((!hasBody&&starOnly(rv,past))||fallbackLine(rv.comment,{locationId:lid(m),storeName:m.title,reviewId:rv.reviewId,past}),m.title,rv.comment,fo({complaint:false,maxLines:1}));
            const altNg=ck(alt);
            if(!altNg.length){proposal={reply:alt,approved:false,reason:'AIの案が型の検査に落ちたため型の一言で作成（'+templateNg.join('・')+'）'};templateNg=[];}
          }
          if(templateNg.length){proposal.approved=false;proposal.reason='型の検査：'+templateNg.join('・');}
          // AIが止まっている・AIの案が検査に通らないときは、口コミの中身から型の一言で組む（空の案を店に送らない）。
          if(!proposal.reply && !isComplaint(rv)){proposal={reply:formatOwnerReply((!hasBody&&starOnly(rv,past))||fallbackLine(rv.comment,{locationId:lid(m),storeName:m.title,reviewId:rv.reviewId,past}),m.title,rv.comment,fo({complaint:false,maxLines:1})),approved:false,reason:'AIが使えないため型の一言で作成'};}
          // 要望の混ざる星4〜5でAIの案が無いときは、良かった点の一言のあとに要望を短く受け止める行を足す（不満の型にしない）。
          if(!proposal.reply && isComplaint(rv) && star>=4){const place=(storeTemplate(lid(m),m.title).industry['不満の2行目'].match(/(店内|院内|社内|スタッフ)/)||['店内'])[0];proposal={reply:formatOwnerReply(fallbackLine(rv.comment,{locationId:lid(m),storeName:m.title,reviewId:rv.reviewId,past})+'\n'+'いただいたお声も'+(place==='スタッフ'?'スタッフで':place+'で')+'共有いたします。',m.title,rv.comment,fo({complaint:false,maxLines:2})),approved:false,reason:'要望が混ざるため店の確認が必要'};}
          if(!proposal.reply && isComplaint(rv)){proposal={reply:formatOwnerReply('ご期待に沿えず申し訳ございません。',m.title,rv.comment,fo({complaint:true})),approved:false,reason:'評価・内容に確認が必要'};}
          // 2026-12-10 社長「AIが使えないためとか書くんじゃねーよ」「AIの口コミの返信の精度を人間が返している…」：
          // AIが使えない・AIの案が検査に落ちたときは、予備の一言で店へ出さない。返信案を残さず、次の回（30分後）に作り直す。
          if(!isComplaint(rv) && /^(AIが使えない|AIの案が型の検査に落ちた|型の検査)/.test(String(proposal.reason||''))){summary.deferred++;(summary.retryLater||=[]).push([m.title,proposal.reason,diag]);continue;}
          if(!proposal.reply) {
            summary.failed.push([m.title,'返信案を生成できませんでした']);
            // An empty draft still exposes Edit to the reviewer. Approval cannot send empty text.
            proposal={reply:'',approved:false,reason:'返信案を手動で入力してください'};
          }
          const storePaused=(await kvGet('meo_paused_stores')||[]).some(x=>String(x.lid)===lid(m));
          if(storePaused){summary.paused.push(m.title);break}
          const currentMode=await kvGet('review_autoreply_mode')||'draft';
          if(currentMode==='off')break;
          if(!proposal.approved||mode!=='auto'||currentMode!=='auto'){
            // 2026-12-10 返信案を作っている間に人がGoogleで返信していたら、カードを出さない（自動投稿の経路と同じ見直し）。
            try{const live=await google(m.locationName+'/reviews/'+encodeURIComponent(rv.reviewId),token);if(live?.reviewReply){summary.skipped++;(summary.repliedMeanwhile||=[]).push(m.title);continue}}catch{}
            const rec={reviewId:rv.reviewId,star:reviewStars(rv),name:rv.reviewer?.displayName||'',review:rv.comment||'',reply:proposal.reply,reason:proposal.reason||'下書きモード',at:new Date().toISOString(),reviewUpdateTime:rv.updateTime||rv.createTime};
            if(existing)Object.assign(existing,rec);else drafts.unshift(rec);
            await kvSet(key,drafts);
            queue.push({...rec,store:m.title,locationName:m.locationName,sid,company:companies[lid(m)]||'',date:String(rv.createTime||'').slice(0,10)});
            past.unshift(proposal.reply);summary.drafted++;continue;
          }
          const url=m.locationName+'/reviews/'+encodeURIComponent(rv.reviewId);
          const live=await google(url,token);
          if(live.reviewReply||live.starRating!==rv.starRating||String(live.comment||'')!==String(rv.comment||'')){summary.skipped++;continue}
          await google(url+'/reply',token,{method:'PUT',body:JSON.stringify({comment:proposal.reply})});
          sentPreviously.add(rv.reviewId);await kvSet('review_reply_sent',[...sentPreviously].slice(-2000));summary.sent++;past.unshift(proposal.reply);
          const log=await kvGet('review_reply_log')||[];
          await kvSet('review_reply_log',[{at:new Date().toISOString(),store:m.title,reviewId:rv.reviewId,star:reviewStars(rv),reply:proposal.reply},...log].slice(0,200));
        }
        // Retry delivery of existing drafts if the confirmation group was not configured on their first run.
        for(const x of drafts)if(x.reviewUpdateTime&&!x.own&&x.reply&&!alerted.has(x.reviewId)&&!queue.some(q=>q.reviewId===x.reviewId)&&rvList.some(r=>r.reviewId===x.reviewId&&!r.reviewReply))
          queue.push({...x,store:m.title,locationName:m.locationName,sid,company:companies[lid(m)]||''});
      }catch(e){summary.failed.push([m.title,e.message])}
    }
    // 送る直前にもう一度Googleを見て、返信済みの口コミはカードから外す（2026-12-10）。
    for(let i=queue.length-1;i>=0;i--){const q=queue[i];try{const live=await google(q.locationName+'/reviews/'+encodeURIComponent(q.reviewId),tokens[q.locationName]);if(live?.reviewReply){queue.splice(i,1);summary.skipped++;(summary.repliedMeanwhile||=[]).push(q.store);}}catch{}}
    if(queue.length){
      const result=await pushReviewAlerts(queue);
      summary.confirmation={sent:result.sent||0,pending:result.items||0,error:result.skipped||result.failed?.length||null};
      // Pending IDs are retained even if push delivery failed. They remain available in the approval queue.
      if(result.deliveredReviewIds){for(const id of result.deliveredReviewIds)alerted.add(id);await kvSet('review_line_alerted',[...alerted].slice(-2000));}
      else if(result.sent && !result.failed?.length){for(const q of queue)alerted.add(q.reviewId);await kvSet('review_line_alerted',[...alerted].slice(-2000));}
    }
    return res.json(summary);
  }finally{
    try{await kvSet('review_slot_'+slot,summary);await kvSet('cron_review_reply_last',summary)}finally{await releaseReviewLock(owner)}
  }
}

// 2026-12-10 社長「現状の口コミでも変な文章などあったら直せ」。Googleに出ている返信を直す。
// 今の返信が before と一字一句同じときだけ after に替える（人が後で直した返信は上書きしない）。直した記録を残す。
export async function fixReply(req,res) {
  const b=req.body||{};
  const m=(await kvGet('managed_locations')||[]).find(m=>lid(m)===String(b.store||''));
  const before=String(b.before||''), after=String(b.after||'').normalize('NFC');
  if(!m || unavailableCard(m) || !b.reviewId || (!before && !b.newReply) || after.length<15 || after.length>1000) return res.status(400).json({error:'店舗・口コミ・直す前と後の返信を指定してください'});
  if(/[!！]|\p{Extended_Pictographic}/u.test(after)) return res.status(400).json({error:'「！」か絵文字があります'});
  // 1件ずつ読むとGoogleが返信の後ろに英訳（(Translated by Google)〜）を付けるので外して比べる。
  const norm=s=>String(s||'').replace(/\r\n/g,'\n').split(/\n\n\(Translated by Google\)/)[0].normalize('NFC').trim();
  const token=(m.storeId && await getAccessToken(m.storeId)) || await getMasterToken();
  const url=m.locationName+'/reviews/'+encodeURIComponent(b.reviewId);
  const rv=await google(url,token);
  const cur=rv.reviewReply?.comment;
  // 返信の無い口コミに新しく返すときは before を空にし newReply を付ける（2026-12-10 社長「内容も相手の内容に対して綺麗に返せ」）。
  if(!cur && !b.newReply) return res.status(409).json({skipped:'返信がありません'});
  if(norm(cur)===norm(after)) return res.json({status:'already'});
  if(cur && norm(cur)!==norm(before)) return res.status(409).json({skipped:'今の返信が直す前の文と違います（人が直した可能性）',...(b.dryRun?{current:cur,sent:before}:{})});
  if(b.dryRun) return res.json({status:'dryRun',before:cur,after});
  await google(url+'/reply',token,{method:'PUT',body:JSON.stringify({comment:after})});
  const log=await kvGet('review_reply_fix_log')||[];
  await kvSet('review_reply_fix_log',[{at:new Date().toISOString(),store:m.title,reviewId:b.reviewId,before:cur,after},...log].slice(0,2000));
  return res.json({status:'fixed'});
}
