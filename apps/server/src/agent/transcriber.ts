// A11 받아쓰기 — 녹음 한 건을 글로. 공급자(STT)는 아직 정하지 않았다(설계 O11): 작업자는 이 모양에만 기댄다.
// 구현은 저장소(#311, 비공개 S3 file_key)에서 녹음을 읽어 공급자에 보내고, 글을 그대로 돌려준다(다듬기는 작업자가 한다).
// ZDR(D4) 확인 전에는 합성 녹음에만 쓴다.

export interface TranscribeInput { shopId: string; contactId: string; fileKey: string; durationMs: number | null }
/** text가 null이면 말소리가 없다(call_no_speech). */
export interface Transcript { text: string | null; model: string }

export interface Transcriber {
  transcribe(input: TranscribeInput): Promise<Transcript>;
}

/** 일시 실패. 작업자가 재시도 간격대로 다시 부른다(통화 3회, DEC-203). */
export class TranscriberUnavailableError extends Error {
  constructor(readonly code: 'missing_api_key' | 'file_unavailable' | 'provider_error' | 'timeout') {
    super(`transcriber unavailable: ${code}`);
    this.name = 'TranscriberUnavailableError';
  }
}
