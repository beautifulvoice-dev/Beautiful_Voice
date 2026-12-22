import { chromium } from 'playwright-core';
import { errorCause } from '../common/error-cause';
import { DatabaseService } from '../database.service';
import { startFakeAdmin } from './fake-admin';
import { flagFailedConfirmations, releaseHeldConfirmations } from './naver-confirm';
import { runNaverOnce } from './naver-runner';

// 네이버 실행기 프로세스. API와 따로 띄운다(브라우저가 메모리를 많이 쓴다).
// 필요: DATABASE_URL·DATABASE_SYSTEM_URL, BV_CHROME_PATH, 그리고 BV_NAVER_ADMIN_URL(관리 화면 주소) 또는 BV_NAVER_FAKE_ADMIN=1(이 프로세스 안의 가상 화면).
// 컨테이너에서는 BV_CHROME_NO_SANDBOX=1(데비안 chromium을 루트 아닌 사용자로 띄울 때 필요).
// 지금은 시험 계정(test_account)만 다룬다. 실제 매장(live)은 실제 화면 절차와 로그인 상태 불러오기가 준비된 뒤 켠다.
// 자동화 흔적을 숨기지 않고, 접속 주소를 바꾸지 않는다(3-5-R2).

const IDLE_MS = 2000;
/** 풀리지 않은 확정 문자를 다시 보는 간격. 작업이 막 성공했으면 기다리지 않는다. */
const RELEASE_EVERY_MS = 30_000;

async function main(): Promise<void> {
  const fake = process.env.BV_NAVER_FAKE_ADMIN === '1' ? await startFakeAdmin(Number(process.env.BV_NAVER_FAKE_ADMIN_PORT ?? 0), process.env.BV_NAVER_FAKE_ADMIN_HOST || undefined) : null;
  const adminBaseUrl = fake?.url ?? process.env.BV_NAVER_ADMIN_URL?.trim();
  if (!adminBaseUrl || !process.env.DATABASE_SYSTEM_URL) throw new Error('BV_NAVER_ADMIN_URL (or BV_NAVER_FAKE_ADMIN=1) and DATABASE_SYSTEM_URL are required');
  const db = new DatabaseService();
  await db.onModuleInit();
  const browser = await chromium.launch({
    executablePath: process.env.BV_CHROME_PATH || undefined,
    args: process.env.BV_CHROME_NO_SANDBOX === '1' ? ['--no-sandbox'] : [],
  });
  let stopping = false;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => { stopping = true; });
  const port = {
    async openPage() {
      // 매장마다 새 문맥: 쿠키·저장소가 다른 매장과 섞이지 않는다.
      const context = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
      return { page: await context.newPage(), close: () => context.close() };
    },
  };
  let releaseAt = 0;
  try {
    while (!stopping) {
      const result = await runNaverOnce(db, port, { adminBaseUrl, writeModes: ['test_account'] }).catch((error: unknown) => {
        console.error(`naver runner tick failed: ${errorCause(error)}`);
        return 'idle' as const;
      });
      if (result === 'succeeded' || Date.now() >= releaseAt) {
        // 문자는 매장 범위(bv_app, DATABASE_URL)로 잡는다. 발송은 지금처럼 발송 워커가 한다.
        releaseAt = Date.now() + RELEASE_EVERY_MS;
        await releaseHeldConfirmations(db).catch((error: unknown) => {
          console.error(`naver confirmation sweep failed: ${errorCause(error)}`);
        });
        await flagFailedConfirmations(db).catch((error: unknown) => {
          console.error(`naver apply-failed sweep failed: ${errorCause(error)}`);
        });
      }
      if (result === 'idle') await new Promise((resolve) => setTimeout(resolve, IDLE_MS));
    }
  } finally {
    await browser.close();
    fake?.server.close();
    await db.onModuleDestroy();
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'naver runner failed');
  process.exitCode = 1;
});
