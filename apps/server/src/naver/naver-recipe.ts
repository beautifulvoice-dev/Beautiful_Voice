import type { Dialog, Locator, Page } from 'playwright-core';
import type { ClaimedNaverJob, FailReason, NaverJobOutcome, StepInfo, WallReason } from './naver-queue';

// 네이버 관리 화면에서 정해 둔 절차를 한 걸음씩 돈다(M9 3-2-R2). AI는 화면을 누르지 않는다.
// - 걸음마다 먼저 벽(로그인·2단계·캡차·모르는 창)을 본다. 벽이면 아무것도 누르지 않고 멈춘다(3-5-R1·R2).
// - 대상은 화면 글자로 찾고, 정확히 하나일 때만 누른다(3-3-R4).
// - 누르기 전에 이미 돼 있는지 보고(3-2-R3), 누른 뒤 화면에서 바뀐 걸 봐야 성공이다.
// 화면 글·사진은 남기지 않는다. 결과는 걸음 번호와 이유 코드뿐이다.

/** 절차가 기대하는 화면 글자. 네이버 화면이 바뀌면 이 묶음을 고쳐 새 판으로 낸다. */
export interface NaverScreenText {
  recipeVersion: string;
  /** 예약 목록 주소. 날짜(YYYY-MM-DD, 매장 시간대)를 받는다. */
  bookingListUrl: (adminBaseUrl: string, day: string) => string;
  row: string;
  /** 줄 안의 예약 번호 칸. 번호는 이 칸 전체가 같을 때만 같은 예약으로 본다(NB-1001 ≠ NB-10010). */
  refCell: string;
  statusPending: string;
  statusConfirmed: string;
  confirmButton: string;
  confirmDialogTitle: string;
  confirmDialogOk: string;
  walls: { login: RegExp; twoFactor: RegExp; captcha: RegExp };
}

/** 시험용 가상 관리 화면의 글자(합성). 실제 네이버 판은 실제 화면 확인 뒤 따로 낸다. */
export const FAKE_ADMIN_TEXT: NaverScreenText = {
  recipeVersion: 'fake-1',
  bookingListUrl: (base, day) => `${base}/bookings?date=${day}`,
  row: '[data-row="booking"]',
  refCell: '[data-col="ref"]',
  statusPending: '확정대기',
  statusConfirmed: '확정',
  confirmButton: '확정하기',
  confirmDialogTitle: '예약을 확정할까요?',
  confirmDialogOk: '확인',
  walls: { login: /로그인|비밀번호/, twoFactor: /2단계 인증|새로운 기기/, captcha: /자동입력 방지|보안문자/ },
};

export class RecipeStop extends Error {
  constructor(readonly outcome: Exclude<NaverJobOutcome, { status: 'succeeded' }>, readonly step: number) {
    super(outcome.reason);
  }
}

const stop = (step: number, outcome: Exclude<NaverJobOutcome, { status: 'succeeded' }>): never => {
  throw new RecipeStop(outcome, step);
};
const fail = (step: number, reason: FailReason, retryable: boolean) => stop(step, { status: 'failed', reason, retryable });

/**
 * 벽 찾기. 로그인 칸(비밀번호 입력)이나 로그인·2단계·캡차 글이 보이면 그 이유, 기대하지 않은 창이 떠 있으면 unknown_dialog.
 * expectedDialog가 있으면 그 제목의 창 하나는 벽이 아니다.
 */
export async function detectWall(page: Page, text: NaverScreenText, expectedDialog?: string): Promise<WallReason | 'unknown_dialog' | null> {
  const body = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
  if (text.walls.captcha.test(body)) return 'wall_captcha';
  if (text.walls.twoFactor.test(body)) return 'wall_two_factor';
  if (await page.locator('input[type="password"]').count() > 0 || /nid\.naver\.com/.test(page.url())) return 'wall_login';
  const dialogs = page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible');
  const count = await dialogs.count();
  if (count === 0) return null;
  if (expectedDialog && count === 1 && (await dialogs.first().innerText()).includes(expectedDialog)) return null;
  // 로그인 글은 목록 화면 머리(로그아웃 등)에도 있을 수 있어, 창 안에 있을 때만 로그인 벽으로 본다.
  if (text.walls.login.test(await dialogs.first().innerText())) return 'wall_login';
  return 'unknown_dialog';
}

export interface RecipeContext {
  page: Page;
  job: ClaimedNaverJob;
  adminBaseUrl: string;
  timeZone: string;
  text?: NaverScreenText;
}

/** 절차를 돌려 결과와 걸음 정보를 돌려준다. 예외는 runner_error(다시 할 수 있음)로 바꾼다. */
export async function runRecipe(ctx: RecipeContext): Promise<{ outcome: NaverJobOutcome; info: StepInfo }> {
  const text = ctx.text ?? FAKE_ADMIN_TEXT;
  const startedAt = Date.now();
  let step = 0;
  const at = (n: number) => { step = n; };
  // 네이티브 창(alert·confirm)은 절차가 기대하지 않으므로 닫고 모르는 창으로 멈춘다.
  let nativeDialog = false;
  const onDialog = (dialog: Dialog) => { nativeDialog = true; void dialog.dismiss().catch(() => undefined); };
  ctx.page.on('dialog', onDialog);
  try {
    if (ctx.job.kind !== 'confirm_request') return fail(0, 'runner_error', false);
    const outcome = await confirmRequest(ctx, text, at, () => nativeDialog);
    return { outcome, info: { recipeVersion: text.recipeVersion, elapsedMs: Date.now() - startedAt } };
  } catch (error) {
    const info = { failedStep: Math.max(step, 1), recipeVersion: text.recipeVersion, elapsedMs: Date.now() - startedAt };
    if (error instanceof RecipeStop) return { outcome: error.outcome, info: { ...info, failedStep: Math.max(error.step, 1) } };
    return { outcome: { status: 'failed', reason: 'runner_error', retryable: true }, info };
  } finally {
    ctx.page.off('dialog', onDialog);
  }
}

async function guard(page: Page, text: NaverScreenText, step: number, native: () => boolean, expectedDialog?: string): Promise<void> {
  if (native()) stop(step, { status: 'failed', reason: 'unknown_dialog', retryable: false });
  const wall = await detectWall(page, text, expectedDialog);
  if (wall === 'unknown_dialog') stop(step, { status: 'failed', reason: 'unknown_dialog', retryable: false });
  else if (wall) stop(step, { status: 'blocked', reason: wall });
}

const dayAndTime = (at: Date, timeZone: string) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(at).map((p) => [p.type, p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
};

/** 줄의 예약 번호 칸 글자. 칸이 하나가 아니면(화면이 바뀜) null — 번호로는 찾지 못한 것으로 본다. */
async function refOf(row: Locator, text: NaverScreenText): Promise<string | null> {
  const cell = row.locator(text.refCell);
  return await cell.count() === 1 ? (await cell.innerText()).trim() : null;
}

/** 요청 확정(3-3). 예약 번호가 있으면 번호로, 없으면 그날 그 시각의 확정대기 줄로 찾는다. */
async function confirmRequest(ctx: RecipeContext, text: NaverScreenText, at: (n: number) => void, native: () => boolean): Promise<NaverJobOutcome> {
  const { page, job } = ctx;
  if (!job.slotStartAt) return fail(0, 'runner_error', false);
  const { day, time } = dayAndTime(job.slotStartAt, ctx.timeZone);

  at(1);
  await page.goto(text.bookingListUrl(ctx.adminBaseUrl, day), { waitUntil: 'domcontentloaded' });
  await guard(page, text, 1, native);

  at(2);
  const rows = page.locator(text.row);
  const matches: Locator[] = [];
  for (let i = 0; i < await rows.count(); i += 1) {
    const row = rows.nth(i);
    const hit = job.naverBookingRef
      ? await refOf(row, text) === job.naverBookingRef.trim()
      : await row.innerText().then((rowText) => rowText.includes(day) && rowText.includes(time));
    if (hit) matches.push(row);
  }
  if (matches.length === 0) return fail(2, 'target_not_found', true);
  if (matches.length > 1) return fail(2, 'ambiguous', false);
  const row = matches[0]!;

  at(3);
  const status = async () => (await row.innerText()).includes(text.statusPending) ? 'pending'
    : (await row.innerText()).includes(text.statusConfirmed) ? 'confirmed' : 'other';
  const before = await status();
  if (before === 'confirmed') return { status: 'succeeded', result: 'already_applied' };
  if (before !== 'pending') return fail(3, 'target_not_found', false);

  at(4);
  const button = row.getByRole('button', { name: text.confirmButton, exact: true });
  if (await button.count() !== 1) return fail(4, 'target_not_found', false);
  await guard(page, text, 4, native);
  await button.click();

  at(5);
  const dialog = page.getByRole('dialog').filter({ hasText: text.confirmDialogTitle });
  await dialog.waitFor({ state: 'visible', timeout: 5000 }).catch(() => undefined);
  await guard(page, text, 5, native, text.confirmDialogTitle);
  if (await dialog.count() !== 1) return fail(5, 'unknown_dialog', false);
  await dialog.getByRole('button', { name: text.confirmDialogOk, exact: true }).click();

  at(6);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    await guard(page, text, 6, native);
    if (await status() === 'confirmed') return { status: 'succeeded', result: 'applied' };
    await page.waitForTimeout(200);
  }
  return fail(6, 'verify_failed', true);
}
