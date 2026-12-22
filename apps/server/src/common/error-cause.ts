// 로그에 남길 실패 원인 한 줄. 오류 문구(message)는 넣지 않는다 — DB·파서 문구에 손님 이름·번호·글이 섞일 수 있다(절대 규칙 8).
// 남기는 것: 오류 이름, 코드(PostgreSQL SQLSTATE·Node 코드), 어긴 제약 이름, 우리 코드의 위치(파일:줄) 최대 3개, 감싼 원인 한 겹.
const SAFE = /^[\w.$-]{1,80}$/;

const field = (error: object, key: string): string | null => {
  const value = (error as Record<string, unknown>)[key];
  return typeof value === 'string' && SAFE.test(value) ? value : null;
};

export function errorCause(error: unknown): string {
  if (typeof error !== 'object' || error === null) return typeof error;
  const one = (e: object) => [field(e, 'name') ?? 'Error', ...['code', 'constraint'].flatMap((k) => (field(e, k) ? [`${k}=${field(e, k)}`] : []))].join(' ');
  const stack = (error as { stack?: unknown }).stack;
  const at = typeof stack !== 'string' ? [] : stack.split('\n')
    .flatMap((line) => /^\s+at .*\/apps\/server\/(?:dist|src)\/([\w./-]+:\d+):\d+\)?$/.exec(line)?.[1] ?? []).slice(0, 3);
  const inner = (error as { cause?: unknown }).cause;
  return [one(error), ...(typeof inner === 'object' && inner !== null ? [`cause=(${one(inner)})`] : []), ...(at.length > 0 ? [`at ${at.join(' < ')}`] : [])].join(' ');
}
