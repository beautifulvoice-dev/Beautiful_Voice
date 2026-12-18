// A3 ④ 카카오 묶음 — 같은 방 말풍선 여러 개를 문의 한 건으로(I-10, DEC-204, AC-AGT-5).
// 마지막 말풍선 뒤 30초 조용하거나 첫 말풍선부터 60초가 되면 묶음을 닫는다. 닫은 뒤 온 말풍선은 새 묶음.
// 순수 함수: 시각은 연락이 받은 시각(occurred_at), "지금"은 서버 시각. 저장·잠금은 작업자가 한다.

export const KAKAO_QUIET_MS = 30_000;
export const KAKAO_MAX_MS = 60_000;

export interface Bubble { id: string; occurredAt: Date }
export interface KakaoBundle { leadId: string; memberIds: string[]; closesAt: Date }

/** 묶음이 닫히는 시각: 마지막 뒤 30초와 첫 수신 뒤 60초 중 이른 쪽. */
const closeAt = (first: Bubble, last: Bubble): Date =>
  new Date(Math.min(last.occurredAt.getTime() + KAKAO_QUIET_MS, first.occurredAt.getTime() + KAKAO_MAX_MS));

/** 한 방의 말풍선(순서 무관)을 묶음으로 나눈다. 묶음의 첫 말풍선이 대표(leadId)다. */
export function splitKakaoBundles(bubbles: readonly Bubble[]): KakaoBundle[] {
  const sorted = [...bubbles].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.id.localeCompare(b.id));
  const bundles: { members: Bubble[] }[] = [];
  for (const bubble of sorted) {
    const open = bundles.at(-1);
    if (open && bubble.occurredAt.getTime() < closeAt(open.members[0]!, open.members.at(-1)!).getTime()) open.members.push(bubble);
    else bundles.push({ members: [bubble] });
  }
  return bundles.map(({ members }) => ({ leadId: members[0]!.id, memberIds: members.map((m) => m.id), closesAt: closeAt(members[0]!, members.at(-1)!) }));
}

/** 지금 닫혀 판정해도 되는 묶음만. 아직 열린 묶음은 다음 차례에 다시 본다. */
export function readyKakaoBundles(bubbles: readonly Bubble[], now: Date): KakaoBundle[] {
  return splitKakaoBundles(bubbles).filter((bundle) => bundle.closesAt.getTime() <= now.getTime());
}

/** 모델·선별에 보낼 한 건의 글. 말풍선을 받은 순서대로 줄바꿈으로 잇는다. */
export const joinBubbles = (texts: readonly string[]): string => texts.join('\n');
