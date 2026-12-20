// #105 이름 확인(v2.6.2 DEC-219, AC-AGT-16·17). 번호는 명단 고객과 같은데 폰 연락처 이름이 명단 이름과 다르면 카드에 표시하고,
// 원장이 어느 이름이 맞는지 한 번 고르기 전에는 수락하지 않는다(422 NAME_UNCONFIRMED). 이름을 자동으로 바꾸지 않는다.
// - 비교할 연락처 이름: 카드를 만든 연락의 표시 이름(sender_label). 문자·통화만 — 카카오 대화명은 원래 다르고, 네이버 알림은 번호가 없다.
// - ASSUMPTION(미-09 연락처 이름 다듬기, 개발팀 몫): 띄어쓰기·기호를 빼고 한쪽이 다른 쪽을 품으면 같은 이름으로 본다
//   ("하늘 26년 12월 블로거" ⊃ "하늘"). 짧은 쪽이 한 글자면 품는 것으로 치지 않고 같을 때만 같다. 숫자만 있는 표시 이름(저장 안 된 번호)은 비교하지 않는다.
// - 원장이 "명단 이름 그대로"를 고르면 그 카드 payload에 nameKept(연락처 이름)·nameKeptCustomer를 남기고, 같은 고객·같은 연락처 이름은
//   다시 묻지 않는다(#105 수락 기준 "별명은 한 번 고르면 다시 묻지 않는다").
import type { PoolClient } from 'pg';

export interface NameMismatch { rosterName: string; contactName: string }

const CHANNELS = new Set(['sms', 'call']);
const squash = (name: string) => name.normalize('NFC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');

/** 순수 비교. 같은 이름으로 보면 null. */
export function compareNames(rosterName: string | null, contactName: string | null): NameMismatch | null {
  if (rosterName === null || contactName === null) return null;
  const roster = squash(rosterName);
  const contact = squash(contactName);
  if (roster === '' || contact === '' || /^\d+$/.test(contact)) return null;
  // 품는 쪽 비교는 짧은 쪽이 두 글자 이상일 때만 — 한 글자("김")면 거의 모든 이름이 통과한다(#341 리뷰). 한 글자는 같을 때만 같은 이름.
  const shorter = roster.length <= contact.length ? roster : contact;
  if (roster === contact || ([...shorter].length >= 2 && (contact.includes(roster) || roster.includes(contact)))) return null;
  return { rosterName, contactName: contactName.trim() };
}

/** 카드 하나의 이름 확인 표시. 원장이 이미 "그대로"를 고른 이름이면 null. */
export async function nameMismatchOf(
  client: PoolClient, shopId: string,
  card: { contactChannel: string | null; contactName: string | null; customerId: string | null; rosterName: string | null },
): Promise<NameMismatch | null> {
  if (card.customerId === null || card.contactChannel === null || !CHANNELS.has(card.contactChannel)) return null;
  const mismatch = compareNames(card.rosterName, card.contactName);
  if (mismatch === null) return null;
  const { rowCount } = await client.query(`
    SELECT 1 FROM crm.action_cards
     WHERE shop_id = $1 AND payload->>'nameKeptCustomer' = $2 AND payload->>'nameKept' = $3 LIMIT 1`,
  [shopId, card.customerId, mismatch.contactName]);
  return rowCount ? null : mismatch;
}
