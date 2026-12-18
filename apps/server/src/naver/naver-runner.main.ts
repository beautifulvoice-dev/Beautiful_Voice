import { chromium } from 'playwright-core';
import { DatabaseService } from '../database.service';
import { runNaverOnce } from './naver-runner';

// 네이버 실행기 프로세스. API와 따로 띄운다(브라우저가 메모리를 많이 쓴다).
// 필요: DATABASE_SYSTEM_URL, BV_NAVER_ADMIN_URL(시험용 가상 관리 화면 주소), BV_CHROME_PATH.
// 지금은 시험 계정(test_account)만 다룬다. 실제 매장(live)은 실제 화면 절차와 로그인 상태 불러오기가 준비된 뒤 켠다.
// 자동화 흔적을 숨기지 않고, 접속 주소를 바꾸지 않는다(3-5-R2).

const IDLE_MS = 2000;

async function main(): Promise<void> {
  const adminBaseUrl = process.env.BV_NAVER_ADMIN_URL?.trim();
  if (!adminBaseUrl || !process.env.DATABASE_SYSTEM_URL) throw new Error('BV_NAVER_ADMIN_URL and DATABASE_SYSTEM_URL are required');
  const db = new DatabaseService();
  await db.onModuleInit();
  const browser = await chromium.launch({ executablePath: process.env.BV_CHROME_PATH || undefined });
  let stopping = false;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => { stopping = true; });
  const port = {
    async openPage() {
      // 매장마다 새 문맥: 쿠키·저장소가 다른 매장과 섞이지 않는다.
      const context = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
      return { page: await context.newPage(), close: () => context.close() };
    },
  };
  try {
    while (!stopping) {
      const result = await runNaverOnce(db, port, { adminBaseUrl, writeModes: ['test_account'] }).catch((error: unknown) => {
        console.error('naver runner tick failed', error instanceof Error ? error.name : 'unknown');
        return 'idle' as const;
      });
      if (result === 'idle') await new Promise((resolve) => setTimeout(resolve, IDLE_MS));
    }
  } finally {
    await browser.close();
    await db.onModuleDestroy();
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'naver runner failed');
  process.exitCode = 1;
});
