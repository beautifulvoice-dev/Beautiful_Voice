/**
 * 출처 열 값(정본 M12-R8) 열 가지. 예약·고객·기록·차단의 출처와 행동 기록의 채널이 이 목록 하나를 같이 쓴다.
 * DB 쪽 정의는 도메인 `crm.source_channel`(030 마이그레이션). 둘 중 하나를 바꾸면 다른 하나도 바꾼다.
 * 카카오와 네이버 톡톡은 12/28까지 값 자리만 둔다(D-13).
 */
export const SOURCE_CHANNELS = [
  'web_manual', // 웹 손 입력
  'app_manual', // 앱 손 입력
  'voice', // 음성(P2)
  'sms', // 문자
  'naver', // 네이버
  'naver_talktalk', // 네이버 톡톡(자리만)
  'call', // 통화
  'kakao', // 카카오(자리만)
  'csv', // CSV·엑셀 가져오기
  'onboarding', // 연락처·장부 옮기기
] as const;

export type SourceChannel = (typeof SOURCE_CHANNELS)[number];

export function isSourceChannel(value: unknown): value is SourceChannel {
  return typeof value === 'string' && (SOURCE_CHANNELS as readonly string[]).includes(value);
}
