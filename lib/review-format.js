const closing = 'この度は誠にありがとうございました。';
const signatures = new Map([
  ['イヤーエステ 耳舎', 'イヤーエステ耳舎'],
  ['新大久保 フラワーカフェ KISS BERRY （キスベリー）', 'KISS BERRY'],
  ['台湾式マッサージ 禅（ZEN）リラクゼーション', '禅'],
  ['美康堂 整体・リンパ・健美リラクゼーション池袋店', '美康堂'],
]);

// 2026-12-10 社長が明洞整体院の書き直しを見て「おけ、この感じにしろ」「今後のAI生成も」。その書き方を見本ごと渡す。
export const ownerReplyStyle = 'その口コミだけに向けた一言を店のスタッフとして書く。口コミにある具体的な語（料理名・施術名・メニュー名・スタッフ名・出来事）を1つか2つそのまま拾い、「〜と伺い嬉しい限りです。」「〜を気に入っていただけて何よりです。」「〜にもお言葉を伝えておきます。」のように応える。口コミに無い時間・数字・値段・効果・事実は書かない。一言に「ありがとう」を書かない（お礼は型で付ける）。喜びの言葉（嬉し・ありがた・喜んで）は1回まで。結びは「嬉しい限りです」「何よりです」「励みになります」「スタッフにも伝えます」「本人も喜んでおります」を口コミに合わせて選ぶ。スタッフ名は「さん」を付けずに書く。会話で返すように書き、過去の返信で使った結び（嬉しい限りです・何よりです 等）と文の形は続けて使わない。口コミの言葉を言い直すだけにせず、店の側の受け止めを自分の言葉で添える（事実は足さない）。店が「安心しました」と書かない。社内の事情（AI・検査・型）は書かない。'
 + '見本（社長承認）：口コミ「立ち仕事を終日やって足が棒のようだった。30分で本当に足が軽くなった。また出張の際はお願いしたい」→reply「立ち仕事のあとの足が軽くなったと伺い嬉しい限りです。」closing「出張の際はまたお待ちしております。」'
 + '／口コミ「蒸しタオルが初めてだけど気持ちいい！サウナ苦手だけど蒸しタオルは平気」→reply「サウナが苦手でも蒸しタオルは平気だったと伺い何よりです。」'
 + '／口コミ「初めてアカスリしてもらいましたが手際の良い施術でとてもサッパリしました。マリさん、ありがとうございます！」→reply「初めてのアカスリでさっぱりしていただけて嬉しい限りです。マリにもお言葉を伝えておきます。」'
 + '／口コミ「マッサージがとても上手でスッキリしました！お姉さんたちもすごく優しくて居心地が良かったです。」→reply「すっきりしていただけて嬉しい限りです。スタッフの優しさと居心地の良さまで感じていただけて何よりです。」'
 + '／口コミ「夏の終わりのアカスリは体がスッキリして気持ち良いです。次は年末に1年のアカを落としに行きます」→reply「夏の終わりのアカスリで体がすっきりしたと伺い何よりです。」closing「年末のアカスリもお待ちしております。」';

const regularVisit = /(?:いつも|毎回|何度も)(?:こちらを|このお店を|ここを)?(?:利用して|通って|お世話に|お願いして)|(?:二|三|[2-9２-９])回目の(?:来店|訪問|利用)|(?:my|our) (?:second|third) visit|(?:I|we) (?:come|visit) regularly/iu;
const greetingLine = /^(?:(?:この度は|いつも)?(?:ご来店|ご利用|ご依頼|ご来院|お越し)(?:いただき|くださり)[、,]?ありがとうございます|ご評価いただきありがとうございます)。/u;

// 2026-12-01 社長確定の型（業種のお礼・一言・締め2行・正式名の署名）で組み立てる。中身は lib/review-template.js。
import { buildReply } from './review-template.js';
export function formatOwnerReply(content, storeName, review = '', opts = {}) {
  const name = String(storeName || '').trim().normalize('NFC');
  const body = String(content || '').normalize('NFC').trim();
  if (!body || !name || /[\r\n]/u.test(name)) return '';
  if (/[\u3099\u309a\u309b\u309c]/u.test(body)) return '';
  const complaint = opts.complaint ?? /申し訳/u.test(body);
  const star = Number(opts.star || 5);
  const hasBody = opts.hasBody ?? Boolean(String(review || '').trim());
  // 本文のある星4〜5は一言を2行まで（2026-12-07）
  const maxLines = opts.maxLines ?? (hasBody && star >= 4 ? 2 : 1);
  return buildReply(body, { storeName: name, locationId: opts.locationId || '', reviewId: opts.reviewId || review, complaint, star, hasBody, closing: opts.closing || '', maxLines, review: String(review || ''), past: opts.past || [] });
}
