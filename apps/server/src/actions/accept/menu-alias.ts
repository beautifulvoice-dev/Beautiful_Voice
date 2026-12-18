import { menuKey } from '@bv/judgment/routing';
import type { PoolClient } from 'pg';

// M4-R13: 원장이 "메뉴 확인" 카드를 수락하며 고른 메뉴는 카드에 적힌 시술명의 별칭으로 그 매장에 기억한다(D-155).
// 다음에 같은 시술명이 오면 메뉴 맞추기 ③으로 바로 맞는다. 원장이 누른 수락이라 AI가 메뉴 설정을 바꾸는 것이 아니다(절대 규칙 3).

const MAX_ALIASES = 50;
const MAX_ALIAS_LENGTH = 40;

/**
 * 별칭은 띄어쓰기·기호를 뺀 꼴로 저장한다(057: 별칭에 띄어쓰기 없음, 한 매장에서 별칭 하나는 메뉴 하나).
 * 같은 별칭이 다른 메뉴에 있으면 원장이 방금 고른 메뉴로 옮긴다(가장 최근 선택이 맞다).
 * ASSUMPTION: 메뉴 이름과 같은 꼴이면·40자를 넘으면·그 메뉴 별칭이 이미 50개면 남기지 않는다(수락은 그대로 된다).
 * 다른 켜진 메뉴의 이름·별칭 안에도 들어 있는 말("관리"처럼 여러 메뉴에 쓰이는 낱말)은 배우지 않는다 — 다음부터 메뉴 확인 없이
 * 그 메뉴로 굳어 버리고 바로 반영(#327)의 메뉴 조건까지 통과하기 때문이다(#330 리뷰). 다른 메뉴의 별칭과 똑같으면 지금처럼 옮긴다.
 * ASSUMPTION: 예약 등록 카드 수락만. 변경 카드는 메뉴가 대상 예약에서 오는 경우가 많아 여기서 배우지 않는다.
 */
export async function learnMenuAlias(client: PoolClient, shopId: string, menuId: string, writtenName: string): Promise<boolean> {
  const alias = menuKey(writtenName);
  if (alias.length === 0 || alias.length > MAX_ALIAS_LENGTH) return false;
  const { rows: [menu] } = await client.query<{ name: string; aliases: string[] }>(
    'SELECT name, aliases FROM crm.menu WHERE shop_id = $1 AND id = $2 FOR UPDATE', [shopId, menuId]);
  if (!menu || menuKey(menu.name) === alias || menu.aliases.includes(alias) || menu.aliases.length >= MAX_ALIASES) return false;
  const { rows: others } = await client.query<{ name: string; aliases: string[] }>(
    'SELECT name, aliases FROM crm.menu WHERE shop_id = $1 AND id <> $2 AND active', [shopId, menuId]);
  const shared = others.some((m) => menuKey(m.name).includes(alias) || m.aliases.some((a) => a !== alias && menuKey(a).includes(alias)));
  if (shared) return false;
  await client.query(`UPDATE crm.menu SET aliases = array_remove(aliases, $3)
     WHERE shop_id = $1 AND id <> $2 AND $3 = ANY(aliases)`, [shopId, menuId, alias]);
  await client.query('UPDATE crm.menu SET aliases = array_append(aliases, $3) WHERE shop_id = $1 AND id = $2', [shopId, menuId, alias]);
  return true;
}
