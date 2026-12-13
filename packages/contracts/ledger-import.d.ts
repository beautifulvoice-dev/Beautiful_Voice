// 종이 장부 사진 판독 API 타입(ledger-import.openapi.yaml, v2.6.2 웹 SLICE-W10). 매장은 로그인 세션으로 정한다(ADR-0009).
// 판독만으로는 고객이 생기지 않는다 — 웹이 rows를 고객 장부 가져오기(imports.d.ts) CSV 줄로 바꿔 그 길로 넣는다.
import type { ErrorResponse, JsonSuccess } from './index';

/**
 * 횟수 표기 읽는 법. 방문 팀이 앞 몇 장을 보고 고른다. AI는 숫자만 옮기고 남은 횟수는 서버 코드가 계산한다.
 * strokes_used = 正자 획수가 쓴 횟수 · paren_remaining = 괄호 숫자가 남은 횟수 ·
 * paren_used = 괄호 숫자가 쓴 횟수 · strike_last_remaining = 줄 안 그은 마지막 숫자가 남은 횟수
 */
export type TallyRule = 'strokes_used' | 'paren_remaining' | 'paren_used' | 'strike_last_remaining';

export type LedgerField = 'name' | 'phone' | 'prepaidBalance' | 'passName' | 'passRemaining' | 'memo';

/**
 * POST /api/ledger-imports/extract — multipart/form-data. Idempotency-Key 필수.
 *   photos: 사진 1~20장(image/jpeg·png, 한 장 10MB·합쳐 60MB 이하)
 *   tallyRule: TallyRule
 *   pledge: 'agreed' (없으면 422)
 * 서버는 사진을 저장하지 않는다. 판독 응답을 보낸 뒤 버리고, 기록에는 장 수·줄 수만 남긴다.
 */
/**
 * 표 한 줄 = 고객 장부 CSV 한 줄. 번호가 있는 손님의 횟수권이 여럿이면 같은 이름·번호로 줄을 더 둔다
 * (가져오기가 같은 번호 줄을 한 고객의 횟수권 여러 개로 묶는다). 더한 줄은 잔액·기록사항이 비어 있다.
 * 번호가 없으면 첫 횟수권만 칸에 두고 나머지는 memo에 적는다.
 */
export interface LedgerRow {
  /** 몇 번째 사진에서 읽었는지(0부터). */
  photoIndex: number;
  /** 사진 안의 위치(0~1 비율). 화면이 원본을 확대해 보일 때 쓴다. 모르면 null. */
  box: { x: number; y: number; w: number; h: number } | null;
  name: string | null;
  phone: string | null;
  prepaidBalance: number | null;
  passName: string | null;
  passRemaining: number | null;
  memo: string | null;
  /** 읽기 어려웠던 칸. 화면이 노란 표시로 알린다. */
  unsure: LedgerField[];
}

export interface LedgerExtractResponse {
  rows: LedgerRow[];
  /** 읽지 못한 사진의 번호(0부터). */
  failedPhotos: number[];
}

/** 처음부터 공통 응답만 쓰는 경로다(api-rules R4): 성공은 늘 { success, data: { ledgerExtract }, error }. */
export type LedgerExtractEnvelope = JsonSuccess<{ ledgerExtract: LedgerExtractResponse }>;

/** 422 PLEDGE_REQUIRED · 422 PHOTO_INVALID(형식·크기·장 수, details.reason) · 503 EXTRACT_UNAVAILABLE(판독 모델 연결 실패). */
export type LedgerExtractError = ErrorResponse<'PLEDGE_REQUIRED' | 'PHOTO_INVALID' | 'EXTRACT_UNAVAILABLE'>;
