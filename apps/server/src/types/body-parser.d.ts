// body-parser는 타입을 싣지 않는다. 가져오기 경로의 JSON 한도(import-body-limit.ts)에 쓰는 json()만 적는다.
declare module 'body-parser' {
  export function json(options?: { limit?: string | number }): (
    request: unknown, response: unknown, next: (error?: unknown) => void,
  ) => void;
}
