// 종이 장부 사진 판독 창구(ledger-import.openapi.yaml, v2.6.2 웹 W10). 화면은 이 인터페이스만 안다.
// 실제 API: POST /api/ledger-imports/extract(multipart + Idempotency-Key) — 매장은 세션(ADR-0009). 판독은 고객을 만들지 않는다.
import type { LedgerExtractResponse, TallyRule } from '@bv/contracts';
import { createContext, useContext, useMemo } from 'react';
import { FAKE_API } from '@/lib/apiMode';
import { http, isRecord, NetworkError, sessionPath, type Http } from '@/lib/http';

export interface LedgerExtractInput {
  photos: readonly File[];
  tallyRule: TallyRule;
}

export interface LedgerImportApi {
  /** 같은 사진·같은 읽는 법 재시도는 같은 키(응답을 못 받았을 때 모델을 두 번 부르지 않게). */
  extract(input: LedgerExtractInput, idempotencyKey: string): Promise<LedgerExtractResponse>;
}

export function createHttpLedgerImportApi(client: Http): LedgerImportApi {
  return {
    async extract({ photos, tallyRule }, idempotencyKey) {
      const body = new FormData();
      for (const photo of photos) body.append('photos', photo);
      body.append('tallyRule', tallyRule);
      body.append('pledge', 'agreed'); // 화면은 서약에 표시해야 사진을 고를 수 있다
      // 이 경로는 Accept와 상관없이 늘 공통 응답({success, data: {ledgerExtract}})을 application/json으로 준다 → 여기서 푼다.
      const payload = await client.send<unknown>('POST', sessionPath('ledger-imports', 'extract'), { body, idempotencyKey });
      const data = isRecord(payload) && isRecord(payload.data) ? payload.data.ledgerExtract : undefined;
      // 모양이 다르면 결과 모름(같은 키로 다시 보내면 서버가 처음 결과를 재생한다)
      if (!isRecord(data) || !Array.isArray(data.rows) || !Array.isArray(data.failedPhotos)) throw new NetworkError();
      return data as unknown as LedgerExtractResponse;
    },
  };
}

/** 서버 없이 화면을 볼 때(가짜 모드)만: 사진마다 합성 손님 한 명, 이름에 "흐림"이 든 사진은 읽지 못함. */
export function createMemoryLedgerImportApi(): LedgerImportApi {
  return {
    async extract({ photos }) {
      const failedPhotos = photos.flatMap((photo, i) => (photo.name.includes('흐림') ? [i] : []));
      const rows = photos.flatMap((_, i) => (failedPhotos.includes(i) ? [] : [{
        photoIndex: i, box: { x: 0.05, y: 0.1, w: 0.9, h: 0.3 }, name: `합성 손님${i + 1}`, phone: `0100000000${i % 10}`,
        prepaidBalance: 30000, passName: '윤곽 10회권', passRemaining: 3, memo: null, unsure: i === 0 ? ['prepaidBalance' as const] : [],
      }]));
      return { rows, failedPhotos };
    },
  };
}

const LedgerImportApiContext = createContext<LedgerImportApi | undefined>(undefined);
export const LedgerImportApiProvider = LedgerImportApiContext.Provider;

/** 주입한 것(테스트) → 가짜 모드면 메모리 → 아니면 실제 API. 배포 빌드에는 가짜가 없다(apiMode). */
export function useLedgerImportApi(): LedgerImportApi {
  const injected = useContext(LedgerImportApiContext);
  return useMemo(() => injected ?? (FAKE_API ? createMemoryLedgerImportApi() : createHttpLedgerImportApi(http)), [injected]);
}
