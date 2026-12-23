// 店からのメールの返事で口コミ返信を承認する（社長指示 2026-12-07「メールも確認して口コミ対応できるようにして」）。
// Xserverの定期処理（line-support/review-mail-reply.php）がinfo@の返事を読み、ここへ渡す。
// 承認と扱うのは次の全部がそろったときだけ。どれか欠けたら送らずに社内のLINEへ知らせる。
//   ・引用部分の確認リンクの署名が正しく、期限内で、返信案が送った時のまま
//   ・差出人が、その店の確認先として照合済みのメールアドレスと同じ
//   ・返事の本文が承認の言葉で、修正や保留の言葉を含まない
import crypto from 'node:crypto';
import {verifyEmailAccess} from './review-confirmation-mail.js';
import {confirmationRevision,cardInScope} from './review-confirmation.js';
import {confirmationAction} from './review-confirmation-runtime.js';
import {asksChange,holdForFix} from './review-naoshi.js';

const NG=/修正|変更|直し|直して|訂正|書き換|待って|保留|送らない|送らないで|止めて|やめて|ダメ|だめ|NG|不可|違う|削除|ちょっと|再考|相談/i;
const OK=/返信して(よ|良)い|返信(を)?(お願い|してください|して下さい|して大丈夫|してOK)|承認(します|いたします|です)?|(この|その)?(内容|文面|文章|返信案|まま)で(大丈夫|問題|良|よ|OK|ＯＫ|お願い|結構)|^(OK|ＯＫ|オッケー|おっけー|大丈夫です|大丈夫|問題ありません|問題ないです|よろしいです|良いです|いいです)/i;

export function judgeMailReply(text){
 const t=String(text||'').normalize('NFKC').replace(/[\s　]+/g,'').slice(0,500);
 if(!t)return 'unclear';
 if(NG.test(t)||asksChange(t))return 'unclear'; // 「この内容でお願いします。最後の一文は消してください」を承認にしない
 return OK.test(t)?'ok':'unclear';
}

export async function mailReplyAction(body,deps){
 const {get,set,config,notify}=deps;
 const messageId=String(body?.messageId||'').slice(0,300),from=String(body?.from||'').trim().toLowerCase();
 const text=String(body?.text||'').slice(0,2000);
 if(!messageId||!from)return {status:'invalid',text:'受け取った内容が足りません。'};
 const doneKey='rv_mail_reply_'+crypto.createHash('sha256').update(messageId).digest('hex').slice(0,32);
 const done=await get(doneKey);if(done)return {...done,duplicate:true};
 const finish=async(result,tell)=>{await set(doneKey,{status:result.status,text:result.text,at:new Date().toISOString()});if(tell)await notify(tell).catch(()=>{});return result;};
 const verified=verifyEmailAccess(String(body?.access||''),await get('review_approve_secret'));
 const head='店からメールで口コミ返信の返事が届きました。\n';
 const quote='\n\n返事の本文：\n'+text.slice(0,200);
 if(!verified)return finish({status:'invalid',text:'確認リンクが期限切れか正しくありません。'},head+'確認リンクが期限切れか正しくないため、自動では承認していません。'+quote);
 const route=config?.enabled&&config.routes.find(r=>r.storeId===verified.storeId&&r.to===verified.to&&r.channel==='email'&&r.verified);
 const p=await get('rv_pending_'+verified.id);
 const store=p?.store||'（店舗不明）',no='\n番号 '+verified.id;
 if(!route||!p||!cardInScope(p,{kind:'store',storeIds:[verified.storeId]}))return finish({status:'invalid',text:'確認先を照合できませんでした。'},head+store+no+'\n確認先を照合できないため、自動では承認していません。'+quote);
 if(String(route.to).toLowerCase()!==from)return finish({status:'from_mismatch',text:'差出人が確認先と違います。'},head+store+no+'\n差出人が登録した確認先と違うため、自動では承認していません。'+quote);
 if(confirmationRevision(p)!==verified.revision)return finish({status:'stale',text:'返信案が送った後に変わっています。'},head+store+no+'\n確認メールを送った後に返信案が変わったため、自動では承認していません。'+quote);
 if(judgeMailReply(text)!=='ok'&&['pending','held'].includes(p.status)&&(NG.test(text)||asksChange(text))){
  // 直しの頼み。カードを直し待ちにして自動の公開を止める（直すのは tools/tenpo-taiou/kuchikomi_naoshi.py）
  await deps.cas('rv_pending_'+p.id,p,holdForFix(p,text,'メール',new Date().toISOString()));
 }
 if(judgeMailReply(text)!=='ok')return finish({status:'unclear',text:'承認の言葉と判断できませんでした。'},head+store+no+'\n承認とは判断できない内容です。返事を読んで対応してください。'+quote);
 const out=await confirmationAction({id:p.id,revision:verified.revision,decision:'ok',reply:p.reply,emailScope:{kind:'store',storeIds:[verified.storeId]},sourceType:'email',userId:route.to},deps);
 const result=out.text||out.messages?.find(m=>m.type==='text')?.text||'処理結果を確認してください。';
 return finish({status:'approved',text:result},head+store+no+'\nメールの返事を承認として扱いました。\n'+result);
}
