// 店の「直してほしい」を受けた口コミの返信案を、直し待ちにする・直した案に差し替えて確認を送り直す。
// 直す中身を作るのは CantikVault/tools/tenpo-taiou/kuchikomi_naoshi.py。ここは受け付けと、差し替える前の最後の検査だけを行う。
import {confirmationRevision,confirmationStoreId} from './review-confirmation.js';
import {checkReply} from './review-template.js';
import {originalComment} from './review-routing.js';
import {findAffirm,findUnsupported,findEffectClaims,findRebuttal} from '../api/_review_safety.js';

export const MAX_FIX=2; // 1枚のカードで自動の直しを行う回数
const ZEN='3635533343268879986';
const ASK=/(丁寧に|簡単に|柔らかく|やわらかく|修正|変更|削除|追加|訂正)して(ください|下さい|ほしい|欲しい|もらえ|いただけ|頂け)|(直して|消して|変えて|入れて|外して|削って|抜いて|短く|長く|書いて)(して)?(ください|下さい|ほしい|欲しい|もらえ|いただけ|頂け|くれ)|しないで|入れないで|書かないで|いらない|いりません|不要|(です|ます)(が|けど)[、。]?.{0,40}(変え|消|外|短|長|入れ|足|抜|直)|빼\s*주|고쳐|수정|바꿔|删|刪|改一下|修改/u;
export const asksChange=text=>ASK.test(String(text||'').normalize('NFKC').replace(/[\s　]+/g,''))||/빼\s*주|고쳐|수정|바꿔|删|刪|改一下|修改/u.test(String(text||''));

const grams=s=>{const t=String(s||'').replace(/\s/g,''),o=new Set();for(let i=0;i<t.length-1;i++)o.add(t.slice(i,i+2));return o;};
function alike(a,b){const x=grams(a),y=grams(b);if(!x.size||!y.size)return 0;let n=0;for(const g of x)if(y.has(g))n++;return 2*n/(x.size+y.size);}
// 送られた文が返信そのものか。迷う物は false（直し待ち）にする。直し待ちにしても失う物は無く、逆は指示の文がGoogleに出る。
export function looksLikeReply(text,current=''){
 const t=String(text||'').trim();
 if(asksChange(t))return false;
 if(/(来店|来院|利用|依頼|お越し|来て).{0,14}(ありがと|有難|有り難)/u.test(t)&&t.replace(/\s/g,'').length>=25)return true;
 if(/\n\s*-.{1,60}-\s*$/u.test(t))return true;
 return alike(t,current)>=0.6;
}
export function holdForFix(p,text,by,at){
 return {...p,status:'fix_requested',fixRequestedAt:at,replyBefore:p.replyBefore||p.reply||'',fixRequests:[...(p.fixRequests||[]),{at,text:String(text).slice(0,2000),by}].slice(-10)};
}

// body={id,revision,reply,requestKey,dryRun}。dryRun が false の時だけ書く。Googleへは何も送らない。
export async function applyFix(body,{get,cas,excluded=()=>false,deliver,now=()=>new Date().toISOString()}){
 const no=error=>({ok:false,error});
 const id=String(body?.id||''),reply=String(body?.reply||'').replace(/\r\n?/g,'\n').trim(),requestKey=String(body?.requestKey||'');
 if(!/^[0-9a-f]{10}$/.test(id)||!/^[0-9a-f]{16}$/.test(requestKey)||!reply||reply.length>1000)return no('番号・依頼の鍵・返信案を指定してください。');
 const key='rv_pending_'+id,p=await get(key);
 if(!p||p.controlTest||p.replace||!p.reviewId)return no('対象のカードがありません。');
 if((p.autoFixes||[]).some(f=>f.requestKey===requestKey&&f.delivered))return no('この依頼は扱い済みです。');
 if(!['pending','held','fix_requested'].includes(p.status))return no('処理済みのカードです。');
 const storeId=confirmationStoreId(p);
 if(storeId===ZEN||excluded(p))return no('返信しない店か停止中の店です。');
 if(!(Number(p.star)>=4))return no('星3以下は自動で直しません。');
 if((p.autoFixes||[]).filter(f=>f.delivered).length>=MAX_FIX)return no('自動の直しの回数を超えました。');
 if(body.revision!==confirmationRevision(p))return no('返信案が変わっています。');
 const latest=await get('rv_latest_'+p.reviewId);
 if(latest&&latest!==id)return no('最新の返信案ではありません。');
 const review=originalComment(p.review)||'',hasBody=!!review.trim();
 const af=findAffirm(reply,p.review),un=findUnsupported(reply,p.review);
 const ng=[...checkReply(reply,{locationId:storeId,storeName:p.store,star:p.star,review:p.review||'',hasBody}),...af.affirm,...af.restated,...un.storeInfo,...un.visit,...findEffectClaims(reply),...findRebuttal(reply)];
 if(ng.length)return no('検査に不合格：'+[...new Set(ng)].join('・').slice(0,200));
 if(body.dryRun!==false)return {ok:true,dryRun:true,id,store:p.store};
 const at=now();
 const next={...p,reply,status:'pending',humanEdited:true,editedBy:'自動の直し',editedAt:at,clockAt:at,replyBefore:p.replyBefore||p.reply||'',
  fixRequests:(p.fixRequests||[]).map(f=>({...f,done:true})),autoFixes:[...(p.autoFixes||[]),{at,requestKey,before:p.reply,delivered:true}]};
 if(!await cas(key,p,next))return no('別の操作が先に反映されました。');
 let r;try{r=await deliver(next);}catch(e){r={sent:0,failed:[[p.store,String(e.message||e)]]};}
 if(!(r.deliveredReviewIds||[]).includes(p.reviewId)){
  // 店へ届いていない案は、自動の公開に進ませない（元のカードの状態へ戻し、直し待ちで止める）
  await cas(key,next,{...p,status:'fix_requested',replyBefore:p.replyBefore||p.reply||'',deliveryFailedAt:at});
  return {ok:false,error:'店へ確認が届きませんでした：'+JSON.stringify(r.failed||[]).slice(0,160)};
 }
 return {ok:true,id,store:p.store,sent:r.sent||1};
}
