import type {
  AcceptSurface, BookingAccepted, NaverFollowUpAccepted, BookingAcceptPreview, BookingCancelAccepted, RevertSmsAccepted, BookingCancelPreview, BookingChangeAccepted, BookingChangePreview, BookingChanges, BookingWarningItem, ConfirmationSmsPlan, InquiryReplied,
} from '@bv/contracts';
import { toLocalParts, type CardFields } from '@bv/scheduling/card-acceptance';
import type { PoolClient } from 'pg';
import { AppointmentM1Service, slotWarnings, versionConflict } from '../../appointments-m1/appointment-m1.service';
import { ApiError } from '../../common/api-error';
import { recordFlowEvent } from '../../common/action-log';
import { recordCardOutcome, traceOf } from '../../common/card-outcome';
import { idempotentWrite, type WriteRequest, type WriteResponse } from '../../common/idempotent-write';
import { lockShopWrites } from '../../common/shop-lock';
import { isSourceChannel, type SourceChannel } from '../../common/source-channel';
import { CustomerService, invalid, UUID } from '../../customers/customer.service';
import type { DatabaseService } from '../../database.service';
import { queueNaverConfirm } from '../../naver/naver-confirm';
import { APPLY_FAILED, confirmHeldSms, createNaverFollowUpCard, TIME_MISMATCH, type NaverFollowUpPayload } from '../../naver/naver-follow-up';
import { planBookingConfirmation } from '../../sms/booking-confirmation';
import { queueRevertCancelSms, type RevertSmsPayload } from '../../sms/booking-revert-sms-card';
import {
  blanksUnconfirmed, nameUnconfirmed, classifyCardAcceptance, notCleanReasons, phoneAsName, planAcceptance, readAcceptBody,
  type AcceptBody, type AcceptCard, type AcceptPlan,
} from './booking-accept-rules';
import { DEFAULT_DURATION_MIN, type HomeCardPayload } from '../home-cards';
import { nameMismatchOf } from '../name-check';
import { isChangeCancelKind, refreshCardTarget, settleChangeCancel, TargetChangedError, type ChangeCancelPayload } from '../change-cancel-cards';
import { learnMenuAlias } from './menu-alias';

/*
 * S05 예약 등록 카드 수락(M5-F2)·미리 보기, 문의 카드 완료(M5-R10). 계약 actions.openapi.yaml /accept·/preview·/reply.
 * 수락은 손 입력과 같은 도메인 쓰기(고객 등록·예약 등록)를 같은 트랜잭션에서 부르고(절대 규칙 4), 예약은 24시간 되돌리기 대상이다(D-118, 설계 24 J1).
 * 판정 순서: 본문 모양 422 → 종류·상태 409 → VERSION_CONFLICT → CARD_EXPIRED(M5-R5: 만료 시각부터 막음) → (알림) CARD_NOT_CLEAN
 * → 카드 값에 달린 422 → BLANKS_UNCONFIRMED → PHONE_IN_USE. 거부되면 트랜잭션이 롤백돼 카드·고객·예약·문자 모두 그대로다.
 */

interface LockedCard {
  id: string;
  kind: string;
  status: string;
  version: number;
  expired: boolean;
  createdAt: Date;
  contactId: string | null;
  contactChannel: string | null;
  /** 카드를 만든 연락의 표시 이름(#105 이름 확인). */
  contactName: string | null;
  customerId: string | null;
  appointmentId: string | null;
  payload: HomeCardPayload | ChangeCancelPayload | RevertSmsPayload | NaverFollowUpPayload;
}

interface CustomerRow { id: string; name: string; phone: string | null; active: boolean; version: number }
interface MenuRow { name: string; durationMin: number | null; cleanupMin: number | null }

type CustomerAction = BookingAcceptPreview['customer']['action'];

export class HomeCardAcceptService {
  constructor(private readonly appointments: AppointmentM1Service, private readonly customers: CustomerService) {}

  accept(database: DatabaseService, shopId: string, cardId: string, request: WriteRequest, response: WriteResponse) {
    const body = readAcceptBody(request.body, 'accept');
    return idempotentWrite(database, shopId, request, response, 200, (client) => this.acceptCard(client, shopId, cardId, body))
      .catch(async (error: unknown) => {
        // D-158: 수락 트랜잭션은 되돌려졌다. 카드의 대상 스냅샷만 따로 고쳐 새 판을 알려 준다 — 원장이 보고 다시 수락하면 통과.
        if (!(error instanceof TargetChangedError)) throw error;
        const refreshed = await database.withShop(shopId, (client) => refreshCardTarget(client, shopId, cardId, body.cardVersion, error.target.appointmentId));
        throw refreshed ? new TargetChangedError(refreshed.target, refreshed.cardVersion) : error;
      });
  }

  reply(database: DatabaseService, shopId: string, cardId: string, request: WriteRequest & { ownerSurface?: 'web' | 'app' }, response: WriteResponse) {
    const cardVersion = readCardVersion(request.body);
    return idempotentWrite(database, shopId, request, response, 200,
      (client) => replyInquiry(client, shopId, cardId, cardVersion, request.ownerSurface ?? 'web'));
  }

  /** 저장 없이 수락 결과를 미리 본다. 같은 쓰기를 세이브포인트 안에서 해 보고 되돌린다 — 경고·고객·확정 문자 판정이 수락과 같다. */
  preview(database: DatabaseService, shopId: string, cardId: string, input: unknown): Promise<BookingAcceptPreview | BookingChangePreview | BookingCancelPreview> {
    const body = readAcceptBody(input, 'preview');
    return database.withShop(shopId, async (client) => isChangeCancelKind(await homeCardKind(client, shopId, cardId))
      ? this.changeCancel(client, shopId, cardId, body, 'preview') as Promise<BookingChangePreview | BookingCancelPreview>
      : this.previewCard(client, shopId, cardId, body));
  }

  /**
   * A6 변경·취소 카드. 잠금·버전·만료는 등록 카드와 같고, 대상 예약 판정·쓰기는 change-cancel-cards가 한다.
   * 수락이면 카드를 처리됨으로 두고 결과를 남긴다(card_kind booking_change·booking_cancel, 대표 수락 숫자 밖).
   */
  private async changeCancel(client: PoolClient, shopId: string, cardId: string, body: AcceptBody, mode: 'accept' | 'preview') {
    const card = await lockCard(client, shopId, cardId);
    assertOpen(card, body.cardVersion);
    if (body.nameCheck !== undefined) throw invalid([{ field: 'nameCheck', code: 'NOT_ALLOWED' }]);
    const payload = card.payload as ChangeCancelPayload;
    const timeZone = await shopTimeZone(client, shopId);
    const settled = await settleChangeCancel(client, shopId, this.appointments, payload, card.version, body, mode, timeZone);
    if ('preview' in settled) return settled.preview;
    const { rows: [resolved] } = await client.query(`
      UPDATE crm.action_cards SET status = 'resolved', resolved_at = clock_timestamp()
       WHERE shop_id = $1 AND id = $2 AND status = 'pending' RETURNING version`, [shopId, card.id]);
    if (!resolved) throw invalidTransition();
    await recordCardOutcome(client, shopId, {
      cardId: card.id, cardKind: payload.kind, actor: 'owner', ...contactOf(card), outcome: 'accepted',
      seenVersion: body.cardVersion, initial: settled.seen, seen: settled.seen, final: settled.final,
      finalRef: { kind: 'appointment', ...settled.finalRef }, acceptSurface: body.acceptSurface!,
      elapsedMs: Math.max(0, Date.now() - card.createdAt.getTime()),
    });
    return settled.accepted;
  }

  /**
   * 되돌리기 취소 문자 카드(D-143, M7-R15). Tier 3 — 원장이 수락해야 취소 문자 한 통이 대기 줄에 들어간다.
   * 판정 순서: (잠금) 처리됨·버전·만료 409 → 알림 수락 409 CARD_NOT_CLEAN(KIND) → 본문에 다른 칸 422 NOT_ALLOWED.
   * 못 보내도(번호·수신 거부·원래 문자 실패·예약 시작) 카드는 닫고 이유를 confirmationSms.reason으로 돌려준다.
   */
  private async revertSms(client: PoolClient, shopId: string, cardId: string, body: AcceptBody): Promise<RevertSmsAccepted> {
    const card = await openSmsOnlyCard(client, shopId, cardId, body);
    const appointmentId = card.appointmentId!;
    const confirmationSms = await queueRevertCancelSms(client, shopId, appointmentId, card.payload as RevertSmsPayload);
    const { rows: [resolved] } = await client.query(`
      UPDATE crm.action_cards SET status = 'resolved', resolved_at = clock_timestamp()
       WHERE shop_id = $1 AND id = $2 AND status = 'pending' RETURNING version`, [shopId, card.id]);
    if (!resolved) throw invalidTransition();
    // 결과 기록은 되돌린 예약 값 그대로(고칠 칸이 없어 늘 그대로 수락). 수락 숫자 집계는 card_kind로 뺀다.
    const { rows: [appointment] } = await client.query<{ version: number; startAt: Date; durationMin: number; menuId: string | null }>(`
      SELECT version, start_at AS "startAt", duration_min AS "durationMin", menu_id AS "menuId"
        FROM crm.appointment WHERE shop_id = $1 AND id = $2`, [shopId, appointmentId]);
    const fields: CardFields = {
      customer: { kind: 'customer', customerId: card.customerId! },
      ...toLocalParts(appointment!.startAt, await shopTimeZone(client, shopId)), durationMin: appointment!.durationMin, menuId: appointment!.menuId,
    };
    await recordCardOutcome(client, shopId, {
      cardId: card.id, cardKind: 'booking_revert_sms', actor: 'owner', outcome: 'accepted',
      seenVersion: body.cardVersion, initial: fields, seen: fields, final: fields,
      finalRef: { kind: 'appointment', id: appointmentId, version: appointment!.version }, acceptSurface: body.acceptSurface!,
      elapsedMs: Math.max(0, Date.now() - card.createdAt.getTime()),
    });
    return { kind: 'booking_revert_sms', outcome: 'accepted', confirmationSms };
  }

  async acceptCard(client: PoolClient, shopId: string, cardId: string, body: AcceptBody): Promise<BookingAccepted | BookingChangeAccepted | BookingCancelAccepted | RevertSmsAccepted | NaverFollowUpAccepted> {
    const kind = await homeCardKind(client, shopId, cardId);
    if (kind === 'booking_revert_sms') return this.revertSms(client, shopId, cardId, body);
    if (kind === 'follow_up') return naverFollowUp(client, shopId, cardId, body);
    if (isChangeCancelKind(kind)) {
      return this.changeCancel(client, shopId, cardId, body, 'accept') as Promise<BookingChangeAccepted | BookingCancelAccepted>;
    }
    const { card, seen, view } = await this.openBooking(client, shopId, cardId, body);
    if (body.acceptSurface === 'notification') {
      const reasons = notCleanReasons(view, body.changes, await this.cardWarnings(client, shopId, view, body.changes));
      if (reasons.length > 0) {
        throw new ApiError(409, 'CARD_NOT_CLEAN', '앱에서 카드를 열어 수락해 주세요.', { reasons });
      }
    }
    const plan = planAcceptance(view, body);
    if (plan.blanks.length > 0) throw blanksUnconfirmed(plan.blanks);
    if (plan.nameUnconfirmed) throw nameUnconfirmed(view.nameMismatch!);
    const menu = await this.readMenu(client, shopId, plan.menuId);
    const written = await this.write(client, shopId, card, view, plan, menu);

    const { rows: [settled] } = await client.query<{ version: number }>(`
      UPDATE crm.action_cards SET status = 'resolved', resolved_at = clock_timestamp(),
             -- #105 "명단 이름 그대로": 같은 고객·같은 연락처 이름은 다시 묻지 않는다(name-check.ts).
             payload = CASE WHEN $3::text IS NULL THEN payload
                            ELSE payload || jsonb_build_object('nameKept', $3::text, 'nameKeptCustomer', $4::text) END
                       -- D-127: 네이버 확정 뒤에 보낼 문자. 실행기가 성공을 남기면 releaseHeldConfirmations가 읽는다.
                       || coalesce($5::jsonb, '{}'::jsonb)
       WHERE shop_id = $1 AND id = $2 AND status = 'pending' RETURNING version`, [shopId, card.id, plan.keepContactName, written.customerId,
      written.smsHeld ? JSON.stringify({ heldConfirmation: { omitCustomerName: plan.nameCleared } }) : null]);
    if (!settled) throw invalidTransition();
    const timeZone = await shopTimeZone(client, shopId);
    const judged = classifyCardAcceptance(seen, body.changes, {
      customerId: written.customerId, startAt: written.startAt, durationMin: written.durationMin, menuId: plan.menuId,
    }, timeZone);
    await recordCardOutcome(client, shopId, {
      cardId: card.id, cardKind: 'booking', actor: 'owner', ...contactOf(card), outcome: 'accepted',
      // ASSUMPTION: 카드의 1판 값은 따로 남기지 않아(새 연락이 오면 payload를 덮어씀) 처음 제안 값 자리에 본 판 값을 넣는다.
      seenVersion: body.cardVersion, initial: judged.seen, seen: judged.seen, final: judged.final,
      finalRef: { kind: 'appointment', id: written.appointmentId, version: written.appointmentVersion },
      acceptSurface: body.acceptSurface!, elapsedMs: Math.max(0, Date.now() - card.createdAt.getTime()),
    });
    return {
      kind: 'booking_registration', outcome: 'accepted', result: judged.outcome, editedFields: judged.editedFields,
      appointmentId: written.appointmentId, appointmentVersion: written.appointmentVersion, customerId: written.customerId,
      startAt: written.startAt, warnings: written.warnings, confirmationSms: written.confirmationSms,
    };
  }

  async previewCard(client: PoolClient, shopId: string, cardId: string, body: AcceptBody): Promise<BookingAcceptPreview> {
    const { card, seen, view } = await this.openBooking(client, shopId, cardId, body);
    const plan = planAcceptance(view, body);
    const menu = await this.readMenu(client, shopId, plan.menuId);
    const slot = slotOf(plan.startAt, plan.durationMin, menu);
    const { durationMin } = slot;
    // 남은 빈 칸은 비운 것으로 쳐서 해 본다. 이름·번호가 다 비면 고객을 만들 수 없어 경고만 본다.
    const dryPlan: AcceptPlan = { ...plan, blanks: [], nameCleared: plan.customerName === null };
    let customer: BookingAcceptPreview['customer'];
    let warnings: BookingWarningItem[];
    let confirmationSms: ConfirmationSmsPlan;
    if (view.customer.id === null && plan.customerName === null && plan.customerPhone === null) {
      customer = { id: null, name: null, phone: null, action: 'create' };
      warnings = (await slotWarnings(client, shopId, { ...slot, staffId: null })).filter(isSlotWarning);
      confirmationSms = { willSend: false, reason: plan.sendConfirmation ? 'missing_phone' : 'turned_off', scheduledAt: null };
    } else {
      await client.query('SAVEPOINT card_preview');
      const written = await this.write(client, shopId, card, view, dryPlan, menu);
      await client.query('ROLLBACK TO SAVEPOINT card_preview');
      customer = written.customer;
      warnings = written.warnings;
      confirmationSms = written.confirmationSms;
    }
    const judged = classifyCardAcceptance(seen, body.changes, {
      customerId: customer.id ?? '00000000-0000-4000-8000-000000000000', startAt: plan.startAt, durationMin, menuId: plan.menuId,
    }, await shopTimeZone(client, shopId));
    return {
      kind: 'booking_registration', cardVersion: card.version, result: judged.outcome, editedFields: judged.editedFields,
      // 새로 등록할 고객은 아직 id가 없다(미리 보기에서 만든 id는 되돌렸다).
      customer: customer.action === 'create' ? { ...customer, id: null } : customer,
      startAt: plan.startAt, durationMin, menu: plan.menuId === null ? null : { id: plan.menuId, name: menu!.name },
      blanks: plan.blanks, warnings, confirmationSms,
    };
  }

  /**
   * 카드를 잠그고 종류·상태·버전·만료를 본 뒤 카드 값을 만든다. seen은 원장이 본 카드(카드에 붙은 고객), view는 수락에 쓸 값
   * (원장이 고른 다른 고객 → 카드에 붙은 고객 → 대기 중에 같은 번호로 등록된 고객 → 처음 보는 손님, M5-R6).
   */
  private async openBooking(client: PoolClient, shopId: string, cardId: string, body: AcceptBody) {
    const card = await lockCard(client, shopId, cardId);
    if (card.kind !== 'booking_registration') throw invalidTransition('WRONG_KIND');
    assertOpen(card, body.cardVersion);
    const payload = card.payload as Extract<HomeCardPayload, { kind: 'booking_registration' }>;
    const linked = card.customerId !== null ? await readCustomer(client, shopId, 'id', card.customerId)
      : payload.customerPhone !== null ? await readCustomer(client, shopId, 'phone', payload.customerPhone) : undefined;
    let chosen = linked;
    if (body.changes.customerId !== undefined) {
      chosen = await readCustomer(client, shopId, 'id', body.changes.customerId);
      if (!chosen) throw invalid([{ field: 'customerId', code: 'INVALID' }]);
    }
    const values = {
      startAt: payload.startAt, durationMin: payload.durationMin, menuId: payload.menuId, menuText: payload.menuText,
      menuCheck: payload.menuCheck, timeCheck: payload.timeCheck, consult: payload.consult === true,
    };
    const asCustomer = (row: CustomerRow | undefined): AcceptCard['customer'] => (row
      ? { id: row.id, name: row.name, phone: row.phone } : { id: null, name: payload.customerName, phone: payload.customerPhone });
    // 카드를 만들 때 붙지 않았던 고객(대기 중 등록)은 본 카드에서는 처음 보는 손님이다 — 그대로 붙으면 "그대로 수락".
    // #105: 카드가 붙인 고객 그대로일 때만 이름을 견준다(원장이 다른 고객을 고르면 그 고객으로 본 것).
    const nameMismatch = chosen !== undefined && chosen.id === card.customerId
      ? await nameMismatchOf(client, shopId, { contactChannel: card.contactChannel, contactName: card.contactName, customerId: chosen.id, rosterName: chosen.name })
      : null;
    const seen: AcceptCard = { ...values, customer: asCustomer(card.customerId !== null ? linked : undefined), nameMismatch };
    const view: AcceptCard = { ...values, customer: asCustomer(chosen), nameMismatch };
    return { card, seen, view };
  }

  /**
   * 알림 수락으로 실제 저장할 칸(원장이 고른 메뉴의 길이·정리 시간 포함)의 겹침·영업시간 경고. 저장(write)과 같은 slotOf를 써서,
   * 메뉴가 빈 카드에 긴 메뉴를 골라 겹치게 되면 깨끗한 카드가 아니다(#273 해나 리뷰).
   */
  private async cardWarnings(client: PoolClient, shopId: string, view: AcceptCard, changes: BookingChanges): Promise<BookingWarningItem[]> {
    const startAt = changes.startAt ?? view.startAt;
    if (startAt === null || view.timeCheck !== null) return [];
    const menu = await this.readMenu(client, shopId, changes.menuId ?? view.menuId);
    const slot = slotOf(startAt, changes.durationMin ?? view.durationMin, menu);
    return (await slotWarnings(client, shopId, { ...slot, staffId: null })).filter(isSlotWarning);
  }

  private async readMenu(client: PoolClient, shopId: string, menuId: string | null): Promise<MenuRow | null> {
    if (menuId === null) return null;
    const { rows: [menu] } = await client.query<MenuRow>(`
      SELECT name, default_duration_min AS "durationMin", default_cleanup_min AS "cleanupMin"
        FROM crm.menu WHERE shop_id = $1 AND id = $2`, [shopId, menuId]);
    if (!menu) throw invalid([{ field: 'menuId', code: 'INVALID' }]);
    return menu;
  }

  /** 고객(등록·되살리기·빈 번호 채우기) → 예약 등록(되돌리기 대상) → 확정 문자. 손 입력과 같은 도메인 쓰기다. */
  private async write(client: PoolClient, shopId: string, card: LockedCard, view: AcceptCard, plan: AcceptPlan, menu: MenuRow | null) {
    const source = sourceOf(card);
    const { customer, action, renamedFrom } = await this.settleCustomer(client, shopId, view, plan, source);
    if (renamedFrom !== undefined) {
      // AC-AGT-17: 고친 기록은 카드 흐름(trace)에 잇는다 — 누가(원장)·언제·어느 고객을 몇 판에서 몇 판으로. 이름 값은 고객 판에 있다.
      await recordFlowEvent(client, shopId, await traceOf(client, shopId, { cardId: card.id, ...contactOf(card) }),
        { eventType: 'customer.renamed', resultCode: 'renamed' }, {
          actor: 'owner', ...(card.contactId !== null && { channel: source }), target: { kind: 'customer', id: customer.id },
          before: { kind: 'customer', id: customer.id, version: renamedFrom }, after: { kind: 'customer', id: customer.id, version: customer.version },
          reasonCode: 'name_check',
        });
    }
    const { durationMin, cleanupMin } = slotOf(plan.startAt, plan.durationMin, menu);
    // ASSUMPTION: 지금 수락 계약(#229)에 담당자 칸이 없어 담당자 미지정으로 등록한다. 매장이 담당자 필수면 422 staffId REQUIRED가 된다.
    // 담당자 칸 추가는 v2.6.2 A7과 함께 A0(주드)과 정한다.
    const saved = await this.appointments.create(client, shopId, {
      customerId: customer.id, menuId: plan.menuId, staffId: null, startAt: plan.startAt, durationMin, cleanupMin, memo: plan.memo,
    }, source, null, { revertible: true });
    // 원장이 확인한 카드라 AI 바로 반영의 10분 늦춤(D-35)은 걸지 않는다. 밤이면 08:00(S5-R4).
    // M4-R13: "메뉴 확인" 카드에서 원장이 고른 메뉴를 적힌 시술명의 별칭으로 기억한다(미리 보기는 저장점에서 되돌린다).
    const written = card.payload as { menuCheck?: boolean; menuText?: string | null };
    if (written.menuCheck && written.menuText && plan.menuId !== null) await learnMenuAlias(client, shopId, plan.menuId, written.menuText);
    // 다녀간 예약은 기록으로만 남기고 문자를 보내지 않는다(AC-AGT-23) — 스위치와 상관없이 turned_off.
    const pastVisit = (card.payload as { pastVisit?: boolean }).pastVisit === true;
    // 네이버 예약 요청이면 네이버에서도 확정한다(ST-M9-11). 확정 문자는 그 확정이 성공한 뒤에 잡는다(D-127) — 여기서는 보낼 수 있는지만 본다.
    const naver = pastVisit ? null : await queueNaverConfirm(client, shopId, {
      cardId: card.id, contactId: card.contactId, appointmentId: saved.id, appointmentVersion: saved.version, startAt: plan.startAt,
    });
    if (naver) await client.query('SAVEPOINT naver_sms_hold');
    let confirmationSms = await planBookingConfirmation(client, shopId, saved.id, {
      send: plan.sendConfirmation && !pastVisit, omitCustomerName: plan.nameCleared,
    });
    // ASSUMPTION: 응답은 "보낼 예정"(willSend) 그대로다. "네이버 확정 뒤 발송" 표시는 계약에 칸이 생기면 넣는다.
    const smsHeld = naver?.result === 'queued' && confirmationSms.willSend;
    if (smsHeld) await client.query('ROLLBACK TO SAVEPOINT naver_sms_hold');
    if (naver && naver.result !== 'queued') {
      // D-186·D-179: 시각을 고쳤거나 처리할 실행기가 없으면 네이버가 확정하지 않으니 문자를 잡지 않고(건너뜀 기록도 되돌린다)
      // 후속 조치 카드에 보류한다. [네이버에서 확정했어요] 때 번호·수신 거부·시각을 다시 판정하므로 원장의 끄기만 카드에 남긴다.
      await client.query('ROLLBACK TO SAVEPOINT naver_sms_hold');
      const reason = naver.result === 'time_changed' ? TIME_MISMATCH : APPLY_FAILED;
      await createNaverFollowUpCard(client, shopId, {
        reason, sourceCardId: card.id, appointmentId: saved.id, customerId: customer.id, requestedStartAt: naver.requestedStartAt,
        send: plan.sendConfirmation, omitCustomerName: plan.nameCleared,
      });
      // 미리 보기·수락 응답도 "지금은 안 보냄"으로 알린다. 끈 경우는 turned_off 그대로.
      if (plan.sendConfirmation) confirmationSms = { willSend: false, reason, scheduledAt: null };
    }
    return {
      appointmentId: saved.id, appointmentVersion: saved.version, customerId: customer.id,
      startAt: new Date(saved.startAt).toISOString(), durationMin,
      warnings: saved.warnings.filter(isSlotWarning), confirmationSms, smsHeld,
      customer: { id: customer.id, name: customer.name, phone: customer.phone, action },
    };
  }

  private async settleCustomer(
    client: PoolClient, shopId: string, view: AcceptCard, plan: AcceptPlan, source: SourceChannel,
  ): Promise<{ customer: CustomerRow; action: CustomerAction; renamedFrom?: number }> {
    let customer = view.customer.id !== null ? await readCustomer(client, shopId, 'id', view.customer.id)
      : plan.customerPhone !== null ? await readCustomer(client, shopId, 'phone', plan.customerPhone) : undefined;
    if (!customer) {
      // 처음 보는 손님: 수락 때 고객으로 등록한다(M5-R6). 이름을 비웠으면 번호를 이름으로 둔다(ASSUMPTION, 미-M6-8 권장안).
      const created = await this.customers.create(client, shopId, {
        name: plan.customerName ?? phoneAsName(plan.customerPhone!), phone: plan.customerPhone,
      }, source);
      return { customer: { id: created.id, name: created.name, phone: created.phone, active: true, version: created.version }, action: 'create' };
    }
    const revive = !customer.active;
    // 기존 고객의 빈 번호만 채운다. 다른 고객이 쓰는 번호면 고객 쓰기가 409 PHONE_IN_USE로 막는다(카드는 그대로).
    const fillPhone = customer.phone === null && plan.customerPhone !== null;
    // #105 rename(AC-AGT-17): 고객 화면 이름 고치기와 같은 도메인 쓰기 — 같은 검사·변경 기록. 받아쓰기 별칭은 만들지 않는다.
    const rename = plan.renameTo !== null && plan.renameTo !== customer.name;
    if (revive || fillPhone || rename) {
      const updated = await this.customers.update(client, shopId, customer.id, {
        version: customer.version, ...(revive && { active: true }), ...(fillPhone && { phone: plan.customerPhone }), ...(rename && { name: plan.renameTo }),
      });
      const before = customer.version;
      customer = { id: updated.id, name: updated.name, phone: updated.phone, active: updated.active, version: updated.version };
      if (rename) return { customer, action: revive ? 'revive' : 'existing', renamedFrom: before };
    }
    return { customer, action: revive ? 'revive' : 'existing' };
  }
}

/**
 * 문의 카드 [문자 앱 열기] — 답장하러 감 → 완료(M5-R10, D-117). 서버는 답장을 보내지 않는다(ST-M5-42).
 * 답장 발송 주체는 지금 저장소 계약을 따른다(v2.6.2 초안과 다름, PM 질문 #145·#146 대기).
 */
export async function replyInquiry(
  client: PoolClient, shopId: string, cardId: string, cardVersion: number, surface: AcceptSurface,
): Promise<InquiryReplied> {
  const card = await lockCard(client, shopId, cardId);
  if (card.kind !== 'inquiry') throw invalidTransition('WRONG_KIND');
  assertOpen(card, cardVersion);
  const { rows: [settled] } = await client.query<{ version: number }>(`
    UPDATE crm.action_cards SET status = 'resolved', resolved_at = clock_timestamp()
     WHERE shop_id = $1 AND id = $2 AND status = 'pending' RETURNING version`, [shopId, card.id]);
  if (!settled) throw invalidTransition();
  // 문의 카드도 결과를 남긴다. 수락 숫자에서 빼는 것은 집계(card_kind = inquiry)가 한다(M5-R15, M12-R16).
  const payload = card.payload as Extract<HomeCardPayload, { kind: 'inquiry' }>;
  const asked = payload.askedStartAt === null ? null : toLocalParts(new Date(payload.askedStartAt), await shopTimeZone(client, shopId));
  const fields: CardFields = {
    customer: card.customerId !== null ? { kind: 'customer', customerId: card.customerId }
      : payload.customerName !== null || payload.customerPhone !== null ? { kind: 'candidate' } : null,
    date: asked?.date ?? null, time: asked?.time ?? null, durationMin: null, menuId: null,
  };
  await recordCardOutcome(client, shopId, {
    cardId: card.id, cardKind: 'inquiry', actor: 'owner', ...contactOf(card), outcome: 'accepted',
    seenVersion: cardVersion, initial: fields, seen: fields, final: fields,
    finalRef: { kind: 'action_card', id: card.id, version: settled.version },
    acceptSurface: surface, elapsedMs: Math.max(0, Date.now() - card.createdAt.getTime()),
  });
  return { status: 'resolved' };
}

/** /preview가 카드 종류를 보고 완료 카드 미리 보기와 갈라 부른다. 없거나 다른 매장 카드면 null. */
export async function homeCardKind(client: PoolClient, shopId: string, cardId: string): Promise<string | null> {
  if (!UUID.test(cardId) || cardId.length !== 36) return null;
  const { rows: [row] } = await client.query<{ kind: string }>('SELECT kind FROM crm.action_cards WHERE shop_id = $1 AND id = $2', [shopId, cardId]);
  return row?.kind ?? null;
}

/** 예약에 실제로 쓸 시간 칸. 길이는 고친 값 → 카드 값 → 메뉴 기본 → 60분, 정리 시간은 메뉴 값. 알림 수락의 겹침 판정·미리 보기·저장이 같이 쓴다. */
function slotOf(startAt: string, durationMin: number | null, menu: MenuRow | null) {
  return { start: new Date(startAt), durationMin: durationMin ?? menu?.durationMin ?? DEFAULT_DURATION_MIN, cleanupMin: menu?.cleanupMin ?? 0 };
}

async function lockCard(client: PoolClient, shopId: string, cardId: string): Promise<LockedCard> {
  if (!UUID.test(cardId) || cardId.length !== 36) throw cardNotFound();
  // 고객·예약·문자 행보다 매장 쓰기 잠금이 먼저다(shop-lock 규칙). 같은 카드를 다른 키로 두 번 누르면 뒤의 것은 처리된 카드를 본다.
  await lockShopWrites(client, shopId);
  const { rows: [card] } = await client.query<LockedCard>(`
    SELECT c.id, c.kind, c.status, c.version, c.created_at AS "createdAt", c.contact_id AS "contactId", ic.channel AS "contactChannel",
      ic.sender_label AS "contactName",
      c.customer_id AS "customerId", c.appointment_id AS "appointmentId", c.payload, coalesce(c.expires_at <= clock_timestamp(), false) AS expired
    FROM crm.action_cards c
    LEFT JOIN crm.inbound_contact ic ON ic.shop_id = c.shop_id AND ic.id = c.contact_id
    WHERE c.shop_id = $1 AND c.id = $2 FOR UPDATE OF c`, [shopId, cardId]);
  if (!card) throw cardNotFound();
  return card;
}

/**
 * 문자 한 통만 결정하는 카드(취소 문자·네이버 후속 조치)의 수락 열기. 고칠 칸이 없다.
 * 판정 순서: (잠금) 처리됨·버전·만료 409 → 알림 수락 409 CARD_NOT_CLEAN(KIND) → 본문에 다른 칸 422 NOT_ALLOWED.
 */
async function openSmsOnlyCard(client: PoolClient, shopId: string, cardId: string, body: AcceptBody): Promise<LockedCard> {
  const card = await lockCard(client, shopId, cardId);
  assertOpen(card, body.cardVersion);
  // ASSUMPTION(계약): 문자를 보내는 카드라 폰 알림 바로 수락은 받지 않는다 — 앱·웹에서 문구를 보고 수락(변경·취소 카드와 같음).
  if (body.acceptSurface === 'notification') throw new ApiError(409, 'CARD_NOT_CLEAN', '앱에서 카드를 열어 수락해 주세요.', { reasons: ['KIND'] });
  const extra = [
    ...Object.keys(body.changes).map((key) => `changes.${key}`),
    ...(body.targetAppointmentId !== undefined ? ['targetAppointmentId'] : []),
    ...(body.clearedBlanks.length > 0 ? ['clearedBlanks'] : []),
    ...(body.nameCheck !== undefined ? ['nameCheck'] : []),
  ];
  if (extra.length > 0) throw invalid(extra.map((field) => ({ field, code: 'NOT_ALLOWED' })));
  return card;
}

/**
 * 네이버 후속 조치 카드 [네이버에서 확정했어요](D-186·D-178). 보류한 확정 문자를 그때 다시 판정해 잡고 카드를 닫는다.
 * 후속 조치는 수락 숫자에 넣지 않아 결과 기록(card_outcomes)을 남기지 않는다(058 7).
 */
async function naverFollowUp(client: PoolClient, shopId: string, cardId: string, body: AcceptBody): Promise<NaverFollowUpAccepted> {
  const card = await openSmsOnlyCard(client, shopId, cardId, body);
  const confirmationSms = await confirmHeldSms(client, shopId, card.payload as NaverFollowUpPayload);
  const { rows: [resolved] } = await client.query(`
    UPDATE crm.action_cards SET status = 'resolved', resolved_at = clock_timestamp()
     WHERE shop_id = $1 AND id = $2 AND status = 'pending' RETURNING version`, [shopId, card.id]);
  if (!resolved) throw invalidTransition();
  return { kind: 'follow_up', outcome: 'accepted', confirmationSms };
}

/** 이미 처리됨 → 버전 → 만료 순. M5-R5: 카드의 만료 시각부터(정각 포함) 수락·문의 완료를 막는다 — 1분 틱이 아직 닫지 않았어도. */
// 오류 코드 이름(VERSION_CONFLICT·INVALID_TRANSITION·CARD_EXPIRED)은 지금 저장소 계약(#229)을 따른다. v2.6.2 초안 이름과의 차이는 PM 질문 #145·#146 대기.
function assertOpen(card: LockedCard, cardVersion: number): void {
  if (card.status !== 'pending') throw invalidTransition();
  if (card.version !== cardVersion) throw versionConflict(card.version);
  if (card.expired) throw new ApiError(409, 'CARD_EXPIRED', '시간이 지나 만료된 카드예요.');
}

async function readCustomer(client: PoolClient, shopId: string, by: 'id' | 'phone', value: string): Promise<CustomerRow | undefined> {
  const { rows: [row] } = await client.query<CustomerRow>(
    `SELECT id, name, phone, active, version FROM crm.customer WHERE shop_id = $1 AND ${by === 'id' ? 'id' : 'phone'} = $2`, [shopId, value]);
  return row;
}

async function shopTimeZone(client: PoolClient, shopId: string): Promise<string> {
  const { rows: [shop] } = await client.query<{ timezone: string }>('SELECT timezone FROM crm.shop WHERE id = $1', [shopId]);
  return shop?.timezone ?? 'Asia/Seoul';
}

/**
 * 수락으로 생기는 예약·고객의 출처 = 카드를 만든 받은 연락의 채널(설계 22 D9). 원장 명령 카드(받은 연락 없음)는 음성.
 * ASSUMPTION: 원장 명령 카드의 출처를 voice로 둔다(정본에 낱말 없음, 카드 채널 null과 같은 뜻).
 */
function sourceOf(card: LockedCard): SourceChannel {
  return isSourceChannel(card.contactChannel) ? card.contactChannel : 'voice';
}

function contactOf(card: LockedCard): { contactId?: string; channel?: SourceChannel } {
  return card.contactId === null ? {} : { contactId: card.contactId, channel: sourceOf(card) };
}

function readCardVersion(input: unknown): number {
  const body = typeof input === 'object' && input !== null && !Array.isArray(input) ? input as Record<string, unknown> : null;
  const extra = body ? Object.keys(body).filter((key) => key !== 'cardVersion') : [];
  if (!body || extra.length > 0 || !Number.isSafeInteger(body.cardVersion) || (body.cardVersion as number) < 1) {
    throw invalid([...(extra.length ? extra : ['cardVersion']).map((field) => ({ field, code: 'INVALID' }))]);
  }
  return body.cardVersion as number;
}

const SLOT_CODES = new Set(['OVERLAP_APPOINTMENT', 'OVERLAP_BLOCK', 'OUTSIDE_BUSINESS_HOURS', 'CLOSED_DAY']);
const isSlotWarning = (w: { code: string }): w is BookingWarningItem => SLOT_CODES.has(w.code);

function cardNotFound() { return new ApiError(404, 'NOT_FOUND', '카드를 찾을 수 없습니다.'); }
function invalidTransition(reason?: 'WRONG_KIND') {
  return new ApiError(409, 'INVALID_TRANSITION', '이미 처리됐거나 바뀐 카드예요. 목록을 새로 불러와 주세요.', reason ? { reason } : {});
}
