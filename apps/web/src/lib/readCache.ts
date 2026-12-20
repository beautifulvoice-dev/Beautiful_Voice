// 이미 본 조회 결과를 잠깐 기억한다 — 화면을 다시 열면 직전 결과를 먼저 보이고 뒤에서 새로 읽는다(useLoad cacheKey).
// 쓰기 요청(http.send)이 나가면 통째로 버린다: 예약 저장·카드 수락·지갑 등 어떤 쓰기든 관련 조회가 낡을 수 있다.
// 탭 메모리에만 있다(새로고침·로그아웃·로그인이면 비워진다 — 로그인·로그아웃도 쓰기 요청이다).
// shortcut: 가짜 API(FAKE_API)의 쓰기는 http를 거치지 않아 버리지 않는다. 화면이 쓰기 뒤 다시 읽으므로 잠깐만 낡는다.
const store = new Map<string, unknown>();
let generation = 0;

export const readCache = {
  get: (key: string): { value: unknown } | undefined => (store.has(key) ? { value: store.get(key) } : undefined),
  /** 지금 세대. 읽기를 시작할 때 받아 두고, 끝났을 때 같은 세대일 때만 기억한다 — 그사이 쓰기가 있었으면 낡은 응답일 수 있다. */
  generation: () => generation,
  set(key: string, value: unknown, since: number) {
    if (since === generation) store.set(key, value);
  },
  clear() {
    store.clear();
    generation += 1;
  },
};
