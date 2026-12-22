import type { Page } from 'playwright-core';
import { claimNaverJob, finishNaverJob, lastHeldSlots, recoverExpiredNaverLeases, type ClaimOptions, type ClaimedNaverJob, type FinishResult } from './naver-queue';
import { runRecipe } from './naver-recipe';
import { errorCause } from '../common/error-cause';
import type { DatabaseService } from '../database.service';

// 실행기 한 바퀴: 지난 임대 회수 → 작업 하나 집기 → 매장 전용 페이지 열기 → 절차 → 결과 남기기.
// 브라우저를 여는 방법(로그인 상태 불러오기 포함)은 밖에서 넣는다. 시험 계정은 로그인 상태 없이 가상 화면을 연다.

export interface NaverBrowserPort {
  /** 이 작업의 매장 전용 페이지. close는 페이지와 그 매장 문맥을 닫는다. */
  openPage(job: ClaimedNaverJob): Promise<{ page: Page; close(): Promise<void> }>;
}

export interface NaverRunnerConfig extends ClaimOptions {
  adminBaseUrl: string;
  /** ASSUMPTION: 매장 시간대는 아직 모두 서울이다. 매장 시간대를 bv_system에 열면 작업에서 읽는다. */
  timeZone?: string;
}

export async function runNaverOnce(
  db: Pick<DatabaseService, 'withSystem'>, browser: NaverBrowserPort, config: NaverRunnerConfig,
): Promise<'idle' | FinishResult> {
  await recoverExpiredNaverLeases(db);
  const job = await claimNaverJob(db, config);
  if (!job) return 'idle';
  let session: Awaited<ReturnType<NaverBrowserPort['openPage']>> | undefined;
  try {
    const previousHeld = job.kind === 'move_block' || job.kind === 'release_block' ? await lastHeldSlots(db, job) : undefined;
    session = await browser.openPage(job);
    const { outcome, info } = await runRecipe({
      page: session.page, job, adminBaseUrl: config.adminBaseUrl, timeZone: config.timeZone ?? 'Asia/Seoul', previousHeld,
    });
    return await finishNaverJob(db, job, outcome, info);
  } catch (error) {
    console.error(`naver job failed in shop ${job.shopId}: ${errorCause(error)}`);
    return finishNaverJob(db, job, { status: 'failed', reason: 'runner_error', retryable: true });
  } finally {
    await session?.close().catch(() => undefined);
  }
}
