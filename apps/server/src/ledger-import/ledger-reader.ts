import type { TallyRule } from '@bv/contracts';
import type { RawCustomer } from './ledger-rules';

// 장부 사진 한 장 → 옮겨 적은 글자(판독 모델 어댑터). 테스트는 가짜 어댑터를 LEDGER_READER로 주입한다.
// 사진은 메모리에서 모델로만 보내고 디스크·DB에 두지 않는다. 오류·로그에 사진·응답 글자를 넣지 않는다.

export interface LedgerPhoto { data: Buffer; mime: 'image/jpeg' | 'image/png' }

export interface LedgerReader {
  /** 읽은 손님들. null = 이 사진은 읽지 못함(failedPhotos). 모델에 닿지 못하면 ReaderUnavailable을 던진다. */
  read(photo: LedgerPhoto, rule: TallyRule): Promise<RawCustomer[] | null>;
}

export const LEDGER_READER = Symbol('LEDGER_READER');

/** 판독 모델 연결 실패(설정 없음·네트워크·인증·과부하) → 요청 전체 503 EXTRACT_UNAVAILABLE. */
export class ReaderUnavailable extends Error {
  constructor() {
    super('ledger reader unavailable');
    this.name = 'ReaderUnavailable';
  }
}

const TALLY_HINT: Record<TallyRule, string> = {
  strokes_used: '正자 획 수(한 획이 1, 正 하나가 5)',
  paren_remaining: '괄호 안 숫자(예: 10(3)이면 3)',
  paren_used: '괄호 안 숫자(예: 10(3)이면 3)',
  strike_last_remaining: '줄이 그어지지 않은 마지막 숫자(예: 10→9→8에서 10·9에 줄이 있으면 8)',
};

export function readPrompt(rule: TallyRule): string {
  return `사진은 피부관리실의 종이 고객 장부 한 장이다. 고객 카드 한 명분일 수도, 여러 손님이 적힌 장부 한 쪽일 수도 있다.
너는 보이는 글자를 옮겨 적기만 한다. 잔액·남은 횟수를 계산하거나 고치지 않고, 적혀 있지 않은 값을 추정하지 않는다. 사진이 돌아가 있으면 돌려서 읽되, box는 돌리기 전 받은 사진 그대로의 방향을 기준으로 적는다.

손님마다 customers에 한 명씩 적는다.
- box: 그 손님 칸이 사진에서 차지하는 위치(왼쪽 위 x·y, 너비 w, 높이 h, 사진 전체를 1로 본 0~1 비율). 모르면 null.
- name, phone: 보이는 그대로. 없으면 빈 문자열.
- visits: 관리 기록표의 내용 있는 줄을 위에서 아래로 모두. line은 1부터 시작하는 실제 줄 번호, session은 회차 손글씨 그대로.
  date·menu·amount·payment는 보이는 그대로(〃도 그대로). 취소선이 있는 줄도 적고 struck을 true로.
- memos: 잔액·입금 같은 메모. fromLine·toLine은 메모가 걸친 줄, text는 원문 그대로. 동그라미면 circled, 메모에 줄이 그어졌으면 struck, 확실하지 않으면 sure를 false로.
- passes: 횟수권마다 한 줄. name은 횟수권 이름, total은 적힌 전체 횟수(10회권이면 10), mark는 ${TALLY_HINT[rule]} 하나를 그대로. 빼거나 더하지 않는다. 모르면 null.
- note: 피부 상태·주의할 점처럼 기록해 둘 글(방문 줄·돈 메모는 빼고). 없으면 빈 문자열.
- unsure: 읽기 어려웠던 칸 이름(name, phone, passName, passRemaining, memo).
사진이 장부가 아니거나 흐려서 읽을 수 없으면 readable을 false로.

JSON 객체 하나만 출력한다:
{"readable": true, "customers": [{"box": null, "name": "", "phone": "", "visits": [{"line": 1, "session": "", "date": "", "menu": "", "amount": "", "payment": "", "struck": false}], "memos": [{"fromLine": 1, "toLine": 1, "text": "", "circled": false, "struck": false, "sure": true}], "passes": [{"name": "", "total": null, "mark": null, "sure": true}], "note": "", "unsure": []}]}`;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const objects = (value: unknown) => (Array.isArray(value) ? value.filter(isObject) : []);

/**
 * 모델 답 → 손님 목록. 모양이 다르면 null(그 사진은 읽지 못함). JSON 형식만 지정하고 안쪽 구조는 강제되지 않으니,
 * 목록 칸은 객체 배열로 맞춰 계산 규칙이 잘못된 모양(visits: {}, passes: [null] 등)으로 깨지지 않게 한다.
 */
export function parseReading(content: string): RawCustomer[] | null {
  const json = /\{[\s\S]*\}/u.exec(content.replace(/```(?:json)?/gu, ''));
  let parsed: unknown;
  try {
    parsed = json ? JSON.parse(json[0]) : null;
  } catch {
    return null;
  }
  if (!isObject(parsed) || parsed.readable === false || !Array.isArray(parsed.customers)) return null;
  return parsed.customers.filter(isObject).map((c) => ({
    ...c, visits: objects(c.visits), memos: objects(c.memos), passes: objects(c.passes), unsure: Array.isArray(c.unsure) ? c.unsure : [],
  }) as unknown as RawCustomer);
}

/**
 * OpenAI 호환 /chat/completions 시각 모델. 키·주소·모델 이름은 환경 변수에서만 읽는다.
 * 공급자의 자료 보관 끄기(ZDR)·학습 제외를 확인했다는 표시(BV_LEDGER_VISION_ZDR_CONFIRMED=true)가 없으면 키가 있어도 보내지 않는다(503).
 * 키만 넣어서 실제 손님 사진이 밖으로 나가는 일을 막는 스위치다.
 */
export class HttpLedgerReader implements LedgerReader {
  async read(photo: LedgerPhoto, rule: TallyRule): Promise<RawCustomer[] | null> {
    const base = process.env.BV_LEDGER_VISION_BASE_URL; const key = process.env.BV_LEDGER_VISION_API_KEY; const model = process.env.BV_LEDGER_VISION_MODEL;
    if (!base || !key || !model || process.env.BV_LEDGER_VISION_ZDR_CONFIRMED !== 'true') throw new ReaderUnavailable();
    let response: Response;
    try {
      response = await fetch(`${base.replace(/\/+$/u, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(120_000),
        body: JSON.stringify({
          model, temperature: 0, response_format: { type: 'json_object' },
          messages: [{ role: 'user', content: [
            { type: 'text', text: readPrompt(rule) },
            { type: 'image_url', image_url: { url: `data:${photo.mime};base64,${photo.data.toString('base64')}` } },
          ] }],
        }),
      });
    } catch {
      throw new ReaderUnavailable();
    }
    // 인증·주소·한도·서버 오류는 연결 실패, 그 밖의 4xx(사진을 받지 못함 등)는 그 사진만 실패로 본다.
    if (response.status >= 500 || [401, 403, 404, 408, 429].includes(response.status)) throw new ReaderUnavailable();
    if (!response.ok) return null;
    let text: string;
    try {
      text = await response.text();
    } catch {
      throw new ReaderUnavailable(); // 200 뒤 본문을 받다 끊김·시간 초과 = 연결 실패(503, 재생에 저장하지 않음)
    }
    let body: { choices?: { message?: { content?: unknown } }[] } | null;
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      return null;
    }
    const content = body?.choices?.[0]?.message?.content;
    return typeof content === 'string' ? parseReading(content) : null;
  }
}
