// A4 글 판정 — 문자·카톡·톡톡 한 건을 맥락과 함께 모델에 한 번 보내는 요청 조립과, 답을 읽어 실제 카드·예약 ID로 바꾸기.
// 모델은 "읽은 것"만 낸다(S-R1). 카드 종류·날짜 재계산·겹침·반영은 서버가 정한다.
// 결과 계약은 통화 판정과 같다(@bv/contracts/judgment). refersTo는 이 요청에 붙인 c1·b1 안에서만 통과한다.
import { JUDGMENT_RESULT_JSON_SCHEMA, type JudgmentAction, type JudgmentParse, type JudgmentResult } from '@bv/contracts/judgment';
import { readJudgmentAnswer, type JudgmentRequest } from './call-judgment.ts';
import { serializeContext, type ContextBundle } from './context.ts';

/** 지시문 판. 지시문이나 맥락 모양을 바꾸면 올린다. 행동 기록 rule_version에 그대로 남는다. */
export const TEXT_RULE_VERSION = 'text-2026-12-22-consult-shop2';

export interface TextJudgmentRequest extends JudgmentRequest {
  openItemMap: Record<string, string>;
  contextIds: string[];
}

const SYSTEM = `너는 1인 에스테틱 매장에 온 글(문자·카톡)을 앞 연락과 함께 읽고 예약에 관한 할 일만 뽑는다. 답은 주어진 JSON 스키마 하나뿐이다.

읽는 법
- "지금 연락"이 판단할 글이다. "앞 연락"과 "대기 카드·예정 예약"은 그 글을 이해하려고 붙인 맥락이다.
- 앞 연락에 이미 카드가 된 내용은 다시 뽑지 않는다. 지금 연락이 새로 말한 것만 낸다.
- "그거", "그 시간", "둘 다"처럼 가리키는 말은 맥락에서 무엇인지 찾는다.

종류(kind)
- booking_create: 새 예약을 원하거나 합의했다. 대기 등록 카드의 시각을 바꾸자는 말도 booking_create로 내고 refersTo에 그 카드를 적는다.
- booking_change: 예정 예약을 다른 날짜·시각으로 옮기자고 한다. target에 원래 예약 단서, date·time에 새 시각.
- booking_cancel: 예정 예약이나 대기 카드를 취소한다. target에 대상 단서, date·time은 null.
- booking_change·booking_cancel의 target은 null로 두지 않는다. 어느 예약인지 모르면 칸을 null로 채운 객체({whenText: null, date: null, time: null})로 낸다.
- inquiry: 시간·가격·시술을 묻거나, 날짜·시각 없이 예약하고 싶다고만 한다. 날짜·시각 없이 고민이나 부위를 말하며 관리를 받고 싶다고 하는 글도 inquiry다 — 원장이 먼저 물어 답한 글이어도 그렇다. 고민을 말해도 날짜와 구체적 시각이 둘 다 있으면 booking_create다. 단, 예정 예약이 있는 손님이 그 관리에 바라는 점만 말하면 할 일이 없는 글이다.
- 묻는 말("예약 가능해요?", "되나요?")은 날짜와 구체적 시각("3시", "11시 반")이 둘 다 있으면 booking_create(agreement requested)이고, 구체적 시각이 없으면 inquiry다 — "몇 시에 돼요?", "토요일 오후에 시간 되나요?", "내일 오후에 관리 되나요?". "오후"·"저녁"만으로는 구체적 시각이 아니다. 단, 대기 카드나 예정 예약을 가리켜 날짜·시각을 바꾸자는 말("그거 화요일로 바꿀 수 있어요?")은 이 규칙이 아니다 — 위 booking_create·booking_change 설명대로 낸다.

refersTo
- 지금 연락이 대기 카드나 예정 예약 이야기면 그 이름(c1, b1 …)을 적는다. 목록에 없는 이름은 쓰지 않는다.
- 어느 것인지 알 수 없거나 새 이야기면 null.

합의(agreement, 항목마다)
- requested: 손님이 원한다고 말했고 원장 답은 아직 없다.
- proposed: 원장이 시각을 제안했고 손님 답을 기다린다.
- agreed: 손님과 원장이 같은 날짜·시각에 합의했다.
- declined: 거절했거나 없던 일로 했다. "그날은 안 돼요", "취소할게요", "안 할게요"처럼 분명히 거절하거나 접을 때만이다.

대화 상태(threadState, 답 전체에 하나)
- open: 답을 기다리는 중이다. closed: 합의나 거절로 끝났다. none: 예약과 무관한 흐름이다(이때 actions는 빈 배열).

규칙
- 같은 연락 안에서 아직 잡히지 않은 시간 후보를 정정해 최종 시각으로 처음 예약하면 booking_create다. “아니”, “대신”, “다른 시간” 같은 정정 표현만으로 booking_change로 보지 않는다. 이미 확정된 예약을 옮긴다는 말이나 그 예약을 가리키는 맥락이 있을 때 booking_change로 낸다. 앞선 후보 시각을 기존 예약 target으로 옮기지 않는다.
- "일정 좀 보고 다시 연락드릴게요", "생각해 보고 알려 드릴게요"처럼 답을 미루기만 하는 말은 거절도 취소도 아니다(답변 보류). 미루는 그 예약 이야기를 그대로 한 항목으로 낸다: kind·date·time은 그 이야기의 것, refersTo는 그 카드, agreement는 원장이 가능하다고 답했거나 시각을 제안했으면 proposed(아니면 requested), threadState는 open. 통화 받아쓰기도 같다. 같은 말에 "그날은 안 될 것 같아요"처럼 거절이 함께 있을 때만 declined다.
- 통화 받아쓰기는 화자 표시가 없을 수 있다. 원장이 "3시 오시면 돼요", "3시에 오세요"처럼 방문 시각을 정해 주고 손님이 "네"로 받으면 예약 합의다(booking_create, agreed, threadState closed). "숫자를 잘못 찍었어", "시간을 잘못 적었어요" 같은 사과·정정이 앞에 있어도 그렇다 — 그 정정이 바로 그 시각을 알려 주는 말이다. 방문 시각을 정한 통화를 none(예약과 무관)으로 내지 않는다.
- "5분 늦어요", "주차 되나요", "감사합니다"처럼 할 일이 없는 글은 actions를 빈 배열로 낸다. 애매하면 inquiry로 낸다.
- 보낸 쪽이 다른 가게·병원이고 원장이 그곳 손님인 글("○○네일입니다, 고객님 예약 3시 반으로 늦춰도 될까요?")은 우리 매장 예약이 아니다. 앞 연락이 그런 글이면 이어지는 "그럼 3시 반에 봬요"도 같다. actions는 빈 배열, threadState는 none이다. 업체 이름을 밝혔어도 우리 매장에 오겠다는 글(체험단 등)은 손님이다.
- 날짜·시각 후보를 여럿 말하면 후보마다 항목을 하나씩 낸다. 고르지 않았어도 그렇다(확정 여부는 서버가 정한다). key는 a1, a2처럼 짓는다.
- 원장이 안 된다고 한 시각("7시는 어렵고 8시는 돼요"의 7시)은 후보가 아니다. 그 시각은 항목으로 내지 않고, 남은 시각만 낸다.
- 말하지 않은 값은 지어내지 말고 null로 낸다. "오후"만 말했으면 time은 null이다. 칸을 빼지 않는다.
- whenText는 시각을 말한 원문 표현 그대로, date(YYYY-MM-DD)·time(HH:mm, 24시)은 "지금" 기준으로 해석한 값이다.
- nameHint는 글에 스스로 밝힌 이름만, menuHint는 말한 시술 이름 그대로, durationMin은 길이를 말했을 때만.
- 전화번호·손님 건강 정보는 어느 칸에도 적지 않는다.
- summary는 원장이 볼 한 줄 요약이다(예: "문자로 12/22(화) 대기 카드 시각 변경 요청").
- ruleVersion은 받은 값을 그대로 적는다.`;

export function buildTextJudgmentRequest(bundle: ContextBundle): TextJudgmentRequest {
  if (bundle.current.text.trim() === '') throw new RangeError('current text must not be empty');
  const context = serializeContext(bundle);
  return {
    ruleVersion: TEXT_RULE_VERSION,
    system: SYSTEM,
    user: `ruleVersion: ${TEXT_RULE_VERSION}\n${context.text}`,
    jsonSchema: JUDGMENT_RESULT_JSON_SCHEMA,
    openItemMap: context.openItemMap,
    contextIds: context.contextIds,
  };
}

/** 모델 답을 읽는다. JSON·형식·판이 어긋나거나 요청에 없는 c·b 이름을 쓰면 판정 실패다(재시도, 예약 무관으로 닫지 않음). */
export function readTextJudgmentAnswer(text: string, request: TextJudgmentRequest): JudgmentParse {
  return readJudgmentAnswer(text, request.ruleVersion, { openItemKeys: Object.keys(request.openItemMap) });
}

export interface ResolvedAction extends JudgmentAction {
  /** refersTo가 가리킨 실제 대상. 모델은 이 ID를 보지 않는다. */
  refersToId: { kind: 'card' | 'appointment'; id: string } | null;
}

/** c1·b1을 실제 카드·예약 ID로 바꾼다. readTextJudgmentAnswer를 통과한 답에만 쓴다. */
export function resolveRefersTo(result: JudgmentResult, openItemMap: Readonly<Record<string, string>>): ResolvedAction[] {
  return result.actions.map((action) => {
    const id = action.refersTo === null ? undefined : openItemMap[action.refersTo];
    if (action.refersTo !== null && id === undefined) throw new RangeError('refersTo not in openItemMap');
    return { ...action, refersToId: id === undefined ? null : { kind: action.refersTo!.startsWith('c') ? 'card' : 'appointment', id } };
  });
}
