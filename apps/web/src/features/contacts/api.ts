// 홈 "읽지 못한 연락"(홈-A) 화면이 기대하는 모양 — 설계 20 §3-2.
// ASSUMPTION: 연락 목록·[확인 완료] API 계약 전 웹 가정(#177 S09-6 해나·옵마). 계약이 나오면 http 구현을 붙인다.

export interface UnreadContact {
  /** 서버 연락 ID(통화 녹음 업로드와 같은 ID). */
  id: string;
  version: number;
  channel: 'sms' | 'call';
  /** 문자 받은 시각 / 통화 시작 시각(UTC ISO). */
  occurredAt: string;
  /** null = 숨긴 번호. */
  phone: string | null;
  customer: { id: string; name: string } | null;
  /** 녹음이 10분 넘게 안 옴(20MB 초과 포함) / 1·5·15분 재시도가 모두 실패. */
  reason: 'no_recording' | 'judgment_failed';
  hasRecording: boolean;
}

export interface UnreadContactDetail extends UnreadContact {
  /** 문자 원문. 통화는 null. */
  body: string | null;
}

export interface UnreadPage {
  items: UnreadContact[];
  nextCursor: string | null;
  /** 읽지 못한 연락 전체 건수(S09-6 "건수와 목록") — 불러온 쪽 수와 상관없다. */
  total: number;
}

export interface ContactsApi {
  listUnread(cursor?: string): Promise<UnreadPage>;
  get(id: string): Promise<UnreadContactDetail>;
  /** <audio src>에 넣을 주소(쿠키 세션). 해나 S11-1 `GET /api/contacts/{id}/recording`. */
  recordingUrl(id: string): string;
  /** [확인 완료] — 홈에서 내린다(정본 D-120). 수동 다시 시도·손 예약은 12/28 밖. */
  acknowledge(id: string, version: number, key: string): Promise<void>;
}

export const reasonText: Record<UnreadContact['reason'], string> = {
  no_recording: '녹음이 오지 않았어요',
  judgment_failed: '읽지 못했어요',
};
