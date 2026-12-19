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
  /** 예약 줄의 상태 칸. 버튼 글자(예약 취소 등)와 섞이지 않게 상태는 이 칸에서만 읽는다. */
  statusCell: string;
  statusCancelled: string;
  cancelButton: string;
  cancelDialogTitle: string;
  changeButton: string;
  changeDialogTitle: string;
  changeDateInput: string;
  changeTimeInput: string;
  changeSubmit: string;
  /** 시간 막기 화면(간단 예약 관리). 시각 줄마다 상태 글과 막기·풀기 버튼이 있다. */
  slotListUrl: (adminBaseUrl: string, day: string) => string;
  slotRow: string;
  slotOpen: string;
  slotBlocked: string;
  blockButton: string;
  releaseButton: string;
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
  statusCell: '[data-col="status"]',
  statusCancelled: '취소',
  cancelButton: '예약 취소',
  cancelDialogTitle: '예약을 취소할까요?',
  changeButton: '예약 변경',
  changeDialogTitle: '예약 시간 변경',
  changeDateInput: 'input[name="date"]',
  changeTimeInput: 'input[name="time"]',
  changeSubmit: '변경하기',
  slotListUrl: (base, day) => `${base}/schedule?date=${day}`,
  slotRow: '[data-row="slot"]',
  slotOpen: '예약 가능',
  slotBlocked: '예약 불가',
  blockButton: '막기',
  releaseButton: '풀기',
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
  /** 옮기기·풀기: 이 대상의 마지막 성공 작업이 실제로 막은 칸. 원래 막혀 있던 칸(preExisting)은 풀지 않는다. */
  previousHeld?: HeldSlot[];
}

export interface HeldSlot { start: string; preExisting: boolean }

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
    const native = () => nativeDialog;
    let outcome: NaverJobOutcome;
    if (ctx.job.kind === 'confirm_request') outcome = await confirmRequest(ctx, text, at, native);
    else if (ctx.job.kind === 'block_time' || ctx.job.kind === 'move_block' || ctx.job.kind === 'release_block') {
      outcome = await syncSlots(ctx, text, at, native);
    } else outcome = await changeOrCancel(ctx, text, at, native);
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

/** [start, end)를 시간 단위로 자른 칸 시작들. 계획기가 이미 단위 바깥쪽으로 넓혀 넣는다(060). */
export function slotStarts(start: Date, end: Date, slotMinutes: number): Date[] {
  const out: Date[] = [];
  for (let t = start.getTime(); t < end.getTime(); t += slotMinutes * 60_000) out.push(new Date(t));
  return out;
}

/**
 * 시간 막기·옮기기·풀기(3-2, M9-R7·R11). 원하는 상태: 새 칸은 막힘, 옛 칸 중 우리가 막은 것(preExisting 아님)은 풀림.
 * 칸마다 지금 상태를 먼저 보고 다를 때만 누른다(3-2-R3). 원래 막혀 있던 칸은 preExisting으로 적어 두고 나중에도 풀지 않는다.
 * 중간에 멈추면 이번에 바꾼 칸을 되돌려 놓고 멈춘다(다시 할 때 우리가 막은 칸을 "원래 막힘"으로 잘못 보지 않게).
 */
async function syncSlots(ctx: RecipeContext, text: NaverScreenText, at: (n: number) => void, native: () => boolean): Promise<NaverJobOutcome> {
  const { job } = ctx;
  const minutes = job.connection.slotMinutes;
  const wanted = job.kind === 'release_block' || !job.slotStartAt || !job.slotEndAt ? [] : slotStarts(job.slotStartAt, job.slotEndAt, minutes);
  const wantedKeys = new Set(wanted.map((d) => d.toISOString()));
  const previous = (ctx.previousHeld ?? []).filter((h) => !wantedKeys.has(new Date(h.start).toISOString()));
  const previousByKey = new Map((ctx.previousHeld ?? []).map((h) => [new Date(h.start).toISOString(), h]));
  const plan = [
    ...wanted.map((d) => ({ at: d, want: 'blocked' as const })),
    ...previous.filter((h) => !h.preExisting).map((h) => ({ at: new Date(h.start), want: 'open' as const })),
  ];
  const held: HeldSlot[] = [];
  const changed: { at: Date; to: 'blocked' | 'open' }[] = [];
  let pressed = false;
  try {
    for (const [index, item] of plan.entries()) {
      const step = index + 1;
      at(step);
      const before = await slotState(ctx, text, item.at, step, native);
      if (item.want === 'blocked') {
        const key = item.at.toISOString();
        // 이미 막혀 있다: 우리가 전에 막은 칸이면 그 표시를 잇고, 처음 보는 칸이면 원래 막혀 있던 칸이다.
        if (before === 'blocked') { held.push({ start: key, preExisting: previousByKey.get(key)?.preExisting ?? true }); continue; }
        await press(ctx, text, item.at, text.blockButton, step, native, () => {
          changed.push({ at: item.at, to: 'blocked' });
          held.push({ start: key, preExisting: false });
        });
      } else {
        if (before === 'open') continue;
        await press(ctx, text, item.at, text.releaseButton, step, native, () => changed.push({ at: item.at, to: 'open' }));
      }
      pressed = true;
      if (await slotState(ctx, text, item.at, step, native) !== item.want) fail(step, 'verify_failed', true);
    }
  } catch (error) {
    await undo(ctx, text, changed).catch(() => undefined);
    throw error;
  }
  return { status: 'succeeded', result: pressed ? 'applied' : 'already_applied', heldSlots: held };
}

async function slotRowAt(ctx: RecipeContext, text: NaverScreenText, at: Date, step: number, native: () => boolean): Promise<Locator> {
  const { day, time } = dayAndTime(at, ctx.timeZone);
  const url = text.slotListUrl(ctx.adminBaseUrl, day);
  if (ctx.page.url() !== url) await ctx.page.goto(url, { waitUntil: 'domcontentloaded' });
  await guard(ctx.page, text, step, native);
  const rows = ctx.page.locator(text.slotRow).filter({ hasText: time });
  const count = await rows.count();
  if (count === 0) return fail(step, 'target_not_found', true);
  if (count > 1) return fail(step, 'ambiguous', false);
  return rows.first();
}

async function slotState(ctx: RecipeContext, text: NaverScreenText, at: Date, step: number, native: () => boolean): Promise<'blocked' | 'open'> {
  const rowText = await (await slotRowAt(ctx, text, at, step, native)).innerText();
  if (rowText.includes(text.slotBlocked)) return 'blocked';
  if (rowText.includes(text.slotOpen)) return 'open';
  return fail(step, 'target_not_found', false);
}

/** 칸의 버튼을 누른다. clicked는 누른 바로 뒤(사후 검사 전)에 부른다 — 뒤에서 멈춰도 되돌리기가 그 칸을 안다(#315 Codex P2). */
async function press(
  ctx: RecipeContext, text: NaverScreenText, at: Date, name: string, step: number, native: () => boolean, clicked?: () => void,
): Promise<void> {
  const button = (await slotRowAt(ctx, text, at, step, native)).getByRole('button', { name, exact: true });
  if (await button.count() !== 1) fail(step, 'target_not_found', false);
  await button.click();
  clicked?.();
  await ctx.page.waitForTimeout(150);
  await guard(ctx.page, text, step, native);
}

/** 이번 시도에서 바꾼 칸을 거꾸로 되돌린다. 벽이 보이면 더 누르지 않는다. */
async function undo(ctx: RecipeContext, text: NaverScreenText, changed: { at: Date; to: 'blocked' | 'open' }[]): Promise<void> {
  const never = () => false;
  for (const c of [...changed].reverse()) {
    const state = await slotState(ctx, text, c.at, 0, never);
    if (state !== c.to) continue;
    await press(ctx, text, c.at, c.to === 'blocked' ? text.releaseButton : text.blockButton, 0, never);
  }
}

/**
 * 네이버에서 온 예약을 바꾸거나 취소(M9-R7·R9). 네이버가 아는 시각(바꾸기는 previous, 취소는 slot)의 확정 예약을 찾는다.
 * 번호가 있으면 번호로, 없으면 그날 그 시각의 확정 줄로. 정확히 하나일 때만 누른다. 이미 바뀌었거나 취소됐으면 누르지 않는다.
 */
async function changeOrCancel(ctx: RecipeContext, text: NaverScreenText, at: (n: number) => void, native: () => boolean): Promise<NaverJobOutcome> {
  const { page, job } = ctx;
  const cancel = job.kind === 'cancel_booking';
  const known = cancel ? job.slotStartAt : job.previousSlotStartAt;
  if (!known || !job.slotStartAt) return fail(0, 'runner_error', false);
  const from = dayAndTime(known, ctx.timeZone);
  const to = dayAndTime(job.slotStartAt, ctx.timeZone);
  const statusOf = async (row: Locator) => (await row.locator(text.statusCell).innerText()).trim();

  at(1);
  await page.goto(text.bookingListUrl(ctx.adminBaseUrl, from.day), { waitUntil: 'domcontentloaded' });
  await guard(page, text, 1, native);

  at(2);
  const rows = page.locator(text.row);
  // 번호가 있으면 번호 칸 전체가 같은 줄만(#314 Codex P2와 같음), 없으면 그날 그 시각의 확정 줄.
  const ref = job.naverBookingRef?.trim() || null;
  const byRef = ref !== null;
  const found = byRef ? rows : rows.filter({ hasText: `${from.day} ${from.time}` });
  const candidates: Locator[] = [];
  for (let i = 0; i < await found.count(); i += 1) {
    const row = found.nth(i);
    if (byRef ? await refOf(row, text) === ref : await statusOf(row) === text.statusConfirmed) candidates.push(row);
  }
  if (candidates.length > 1) return fail(2, 'ambiguous', false);
  const row = candidates[0];

  at(3);
  if (cancel) {
    if (!row) return fail(3, 'target_not_found', true);
    if (await statusOf(row) === text.statusCancelled) return { status: 'succeeded', result: 'already_applied' };
    if (await statusOf(row) !== text.statusConfirmed) return fail(3, 'target_not_found', false);
  } else {
    // 번호로 찾은 줄이 이미 새 시각이면 끝. 번호가 없으면 옛 시각 줄이 없고 새 시각 확정 줄이 하나일 때 끝으로 본다.
    if (row && (await row.innerText()).includes(`${to.day} ${to.time}`)) return { status: 'succeeded', result: 'already_applied' };
    if (!row) {
      if (byRef) return fail(3, 'target_not_found', true);
      await page.goto(text.bookingListUrl(ctx.adminBaseUrl, to.day), { waitUntil: 'domcontentloaded' });
      await guard(page, text, 3, native);
      const moved = page.locator(text.row).filter({ hasText: `${to.day} ${to.time}` });
      return await moved.count() === 1 ? { status: 'succeeded', result: 'already_applied' } : fail(3, 'target_not_found', true);
    }
    if (await statusOf(row) !== text.statusConfirmed) return fail(3, 'target_not_found', false);
  }

  at(4);
  const button = row.getByRole('button', { name: cancel ? text.cancelButton : text.changeButton, exact: true });
  if (await button.count() !== 1) return fail(4, 'target_not_found', false);
  await guard(page, text, 4, native);
  await button.click();

  at(5);
  const title = cancel ? text.cancelDialogTitle : text.changeDialogTitle;
  const dialog = page.getByRole('dialog').filter({ hasText: title });
  await dialog.waitFor({ state: 'visible', timeout: 5000 }).catch(() => undefined);
  await guard(page, text, 5, native, title);
  if (await dialog.count() !== 1) return fail(5, 'unknown_dialog', false);
  if (cancel) await dialog.getByRole('button', { name: text.confirmDialogOk, exact: true }).click();
  else {
    await dialog.locator(text.changeDateInput).fill(to.day);
    await dialog.locator(text.changeTimeInput).fill(to.time);
    await dialog.getByRole('button', { name: text.changeSubmit, exact: true }).click();
  }

  at(6);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    await guard(page, text, 6, native);
    // 바꾼 줄은 옛 시각으로 다시 못 찾으니, 번호(없으면 새 시각)로 다시 찾는다.
    const done = cancel ? await statusOf(row) === text.statusCancelled
      : await page.locator(text.row).filter({ hasText: job.naverBookingRef ?? `${to.day} ${to.time}` })
        .filter({ hasText: `${to.day} ${to.time}` }).count() === 1;
    if (done) return { status: 'succeeded', result: 'applied' };
    await page.waitForTimeout(200);
  }
  return fail(6, 'verify_failed', true);
}
