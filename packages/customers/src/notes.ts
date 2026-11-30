// 고객 누적 기록 — rev.3.1 §4.1(BEA-227 ③, 설계 D2). 기록은 쓰기만 하고 고치거나 지우지 않는다(원본 불변).
// 웹 기록 쓰기·등록 화면 "특이사항"(firstNote)·음성 메모가 같은 규칙을 쓴다(절대 규칙 4). 외부 의존성 없는 순수 함수.

export interface NoteFieldError {
  field: "content";
  code: "CONTENT_REQUIRED";
}

export type NoteResult = { ok: true; value: string } | { ok: false; errors: NoteFieldError[] };

/** 앞뒤 공백만 정리한다(유니코드 NFC, 줄바꿈 유지). 비었거나 공백뿐이면 CONTENT_REQUIRED. */
export function validateNoteContent(raw: string): NoteResult {
  const value = raw.normalize("NFC").trim();
  return value === "" ? { ok: false, errors: [{ field: "content", code: "CONTENT_REQUIRED" }] } : { ok: true, value };
}
