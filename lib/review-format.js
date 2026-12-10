const closing = 'この度は誠にありがとうございました。';
const signatures = new Map([
  ['イヤーエステ 耳舎', 'イヤーエステ耳舎'],
  ['新大久保 フラワーカフェ KISS BERRY （キスベリー）', 'KISS BERRY'],
  ['台湾式マッサージ 禅（ZEN）リラクゼーション', '禅'],
  ['美康堂 整体・リンパ・健美リラクゼーション池袋店', '美康堂'],
]);

export const ownerReplyStyle = '店舗のスタッフとして、口コミにある具体的な一点に丁寧な日本語で応えてください。感想の丸写し、宣伝、過度な敬語、同じ語尾の繰り返しを避けてください。句点で改行し、読点は意味の切れ目にだけ使ってください。「いただき」の直後にお礼や感想が続く場合は読点を入れず、挨拶の後に同じお礼を重ねないでください。定型のお礼と署名はシステムで付けるため、本文だけを書いてください。';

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
  return buildReply(body, { storeName: name, locationId: opts.locationId || '', reviewId: opts.reviewId || review, complaint, star, hasBody, closing: opts.closing || '', maxLines, review: String(review || '') });
}
