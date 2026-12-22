// A8 네이버 알림 작업자 — 받은 네이버 알림을 규칙(@bv/judgment/naver-rules)으로 읽고 길을 정한다(명세 2.5절, 결정 1-1, #103).
// 모델을 부르지 않으므로 집기·처리·저장을 한 트랜잭션에서 끝낸다(판정 작업자와 달리 lease가 필요 없다).
//
// | 읽은 결과 | 길 |
// |---|---|
// | 예약 확정 | 열쇠(HMAC)가 같은 살아 있는 예약 있음 → ignored naver_duplicate (N-R2)
// |           | 이름 없는 알림 → 같은 시작 시각의 5분 안 자동 등록과 짝 → naver_duplicate, 짝이 없으면 카드 (N-R2, DEC-210)
// |           | 스위치 꺼짐·담당자 필수·예약·차단과 겹침 → 등록 카드 (N-R11·N-R4)
// |           | 신청 카드를 수락해 이미 넣은 예약과 같으면 중복으로 끝낸다(#386 리뷰)
// |           | 그 밖 → 고객 없이 이름만 가진 예약 + 같은 시각의 대기 네이버 카드 대체 + 손님 묻기 카드 (N-R3·N-R6)
// | 예약 신청 | 등록 카드(채널 네이버)
// | 예약 취소 | 열쇠 또는 (이름, 시각)으로 살아 있는 네이버 예약이 하나면 수락 없이 취소(사전 안내도 취소, N-R10). 여럿이거나 이름을 고쳐 수락한 예약이면 취소 카드
// | 예약 변경 | 같은 이름의 앞으로의 네이버 예약이 있으면 변경 카드(이미 새 시각이면 중복으로 끝냄, D-186 뒤), 없으면 새 시각으로 등록 카드
// | 날짜 없음 | context naver_without_slot · 꼴 불일치 → 등록 카드(시각 없음)
//
// 기록에는 사유 코드만. 손님 이름·글은 넣지 않는다(059가 예약 이력에서도 guest_name을 뺀다).
import { createHmac } from 'node:crypto';
import { changeCancelExpiresAt } from '@bv/scheduling/booking-target-card';
import { matchMenu } from '@bv/judgment/routing';
import { readNaverNotification, type NaverReading } from '@bv/judgment/naver-rules';
import { screenContact } from '@bv/judgment/screening';
import type { PoolClient } from 'pg';
import { AppointmentM1Service } from '../appointments-m1/appointment-m1.service';
import type { ChangeCancelPayload } from '../actions/change-cancel-cards';
import { createHomeCard, DEFAULT_DURATION_MIN, type HomeCardPayload } from '../actions/home-cards';
import { recordFlowEvent } from '../common/action-log';
import { lockShopWrites } from '../common/shop-lock';
import { recordCardOutcome } from '../common/card-outcome';
import type { DatabaseService } from '../database.service';
import { loadContext, type LoadedContact } from './context-loader';

export const NAVER_PICK_LIMIT = 25;
const HOUR = 3_600_000;
const PAIR_WINDOW = "interval '5 minutes'";
/** customer_link 카드 만료 = 예약 시각 + 24시간(DEC-208). */
const LINK_TTL_MS = 24 * HOUR;

type Slot = Extract<NaverReading, { result: 'slot' }>;
type End = { status: 'structured' | 'context' | 'ignored'; filterReason: string | null; code: string };

/**
 * 네이버 예약 열쇠(059 naver_booking_key): (다듬은 이름, 시작 시각, 다듬은 시술명)의 HMAC-SHA256.
 * 알림에 예약 번호가 없어 이것으로 같은 예약을 알아본다. 이름을 그대로 두지 않으려고 HMAC.
 * ASSUMPTION: 키는 BV_NAVER_KEY_SECRET(64자리 16진수). 개발·테스트에서 비어 있으면 고정 개발 키, 운영에서 비면 작업자가 시작하지 않는다.
 */
/** 열쇠용 다듬기: NFKC·소문자·공백과 문장부호·기호 빼기. */
const trimKey = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');

export function naverBookingKey(secret: Buffer, shopId: string, name: string, startAt: string, menu: string | null): Buffer {
  return createHmac('sha256', secret).update(['naver_booking_key', shopId, trimKey(name), new Date(startAt).toISOString(), menu === null ? '' : trimKey(menu)].join('\u0000')).digest();
}

export function naverKeySecretFromEnv(env: NodeJS.ProcessEnv = process.env): Buffer {
  const raw = env.BV_NAVER_KEY_SECRET?.trim() ?? '';
  if (/^[0-9a-f]{64}$/i.test(raw)) return Buffer.from(raw, 'hex');
  if (env.NODE_ENV === 'production') throw new Error('BV_NAVER_KEY_SECRET must be 64 hex characters');
  return Buffer.alloc(32, 7);
}

export class NaverWorker {
  private readonly appointments = new AppointmentM1Service();
  /** 이번 처리에서 판정 사건을 이미 남긴 연락. 처리를 시작할 때 비운다(트랜잭션이 되돌려지면 사건도 없다). */
  private readonly logged = new Set<string>();

  constructor(
    private readonly db: DatabaseService,
    private readonly secret: Buffer = naverKeySecretFromEnv(),
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** 매장 하나의 받은 네이버 알림을 받은 순서대로 처리한다. 처리한 건수. */
  async runShop(shopId: string): Promise<number> {
    const ids = await this.db.withShop(shopId, async (client) => (await client.query<{ id: string }>(`
      SELECT id FROM crm.inbound_contact
       WHERE shop_id = $1 AND status = 'received' AND channel = 'naver' AND erased_at IS NULL
       ORDER BY occurred_at, id LIMIT ${NAVER_PICK_LIMIT}`, [shopId])).rows.map((r) => r.id));
    let done = 0;
    for (const id of ids) {
      const handled = await this.db.withShop(shopId, async (client) => {
        try {
          return await this.handle(client, shopId, id);
        } finally {
          this.logged.delete(id);
        }
      });
      if (handled) done += 1;
    }
    return done;
  }

  private async handle(client: PoolClient, shopId: string, contactId: string): Promise<boolean> {
    // 다른 쓰기(카드 수락·손 입력·판정 저장)와 같은 순서로 잡는다: 매장 쓰기 잠금 → 연락 줄 → 예약·카드 쓰기(#334 리뷰, #322와 같음).
    await lockShopWrites(client, shopId);
    const { rowCount } = await client.query(`
      SELECT 1 FROM crm.inbound_contact WHERE shop_id = $1 AND id = $2 AND status = 'received' AND channel = 'naver' AND erased_at IS NULL
         FOR UPDATE SKIP LOCKED`, [shopId, contactId]);
    if (!rowCount) return false;
    const loaded = await loadContext(client, shopId, contactId);
    // 선별 입력이 없는 건 통화뿐(#325, 녹음은 선별하지 않음). 여기는 네이버만 집으니 없으면 건드리지 않는다.
    if (!loaded || loaded.screening === null) return false;
    const { screening } = loaded;
    const screened = screenContact(screening);
    if (screened.action === 'close') {
      await this.finish(client, shopId, loaded.contact, { status: screened.status, filterReason: screened.filterReason, code: screened.filterReason });
      return true;
    }
    const reading = readNaverNotification(screening.senderLabel ?? '', screening.text, loaded.contact.occurredAt);
    await this.finish(client, shopId, loaded.contact, await this.route(client, shopId, loaded.contact, reading));
    return true;
  }

  private async route(client: PoolClient, shopId: string, contact: LoadedContact, reading: NaverReading): Promise<End> {
    if (reading.result === 'no_slot') return { status: 'context', filterReason: 'naver_without_slot', code: 'naver_without_slot' };
    // ASSUMPTION: 꼴에 맞지 않는 네이버 알림은 모델을 거치지 않고 바로 시각 없는 등록 카드로 내린다(명세: 모델 판정 결과도 늘 카드).
    if (reading.result === 'unknown') return this.registrationCard(client, shopId, contact, null, `naver_unread_${reading.why}`);
    switch (reading.kind) {
      case 'request': return this.registrationCard(client, shopId, contact, reading, 'naver_request');
      case 'confirmed': return this.confirmed(client, shopId, contact, reading);
      case 'cancelled': return this.cancelled(client, shopId, contact, reading);
      case 'changed': return this.changed(client, shopId, contact, reading);
    }
  }

  private async confirmed(client: PoolClient, shopId: string, contact: LoadedContact, slot: Slot): Promise<End> {
    const duplicate: End = { status: 'ignored', filterReason: 'naver_duplicate', code: 'naver_duplicate' };
    if (slot.name === null) {
      // 이름 없는 알림(앱 두 곳 중 한쪽)은 같은 시작 시각의 5분 안 자동 등록과 짝짓는다(ST-M9-7).
      const { rowCount } = await client.query(`
        SELECT 1 FROM crm.appointment a JOIN crm.inbound_contact c ON c.shop_id = a.shop_id AND c.id = a.auto_applied_contact_id
         WHERE a.shop_id = $1 AND a.created_source = 'naver' AND a.auto_applied_at IS NOT NULL AND a.status NOT IN ('voided', 'cancelled')
           AND a.start_at = $2 AND c.occurred_at BETWEEN $3::timestamptz - ${PAIR_WINDOW} AND $3::timestamptz + ${PAIR_WINDOW}`,
      [shopId, slot.startAt, contact.occurredAt]);
      if (rowCount) return duplicate;
      // 자동 반영 OFF 등으로 같은 예약이 이미 대기 카드로 떠 있으면(이름 있는 알림이 먼저 온 경우) 카드를 또 만들지 않는다.
      const { rowCount: carded } = await client.query(`
        SELECT 1 FROM crm.action_cards a JOIN crm.inbound_contact c ON c.shop_id = a.shop_id AND c.id = a.contact_id
         WHERE a.shop_id = $1 AND a.status = 'pending' AND a.kind = 'booking_registration' AND c.channel = 'naver' AND c.id <> $4
           AND a.payload->>'startAt' IS NOT NULL AND (a.payload->>'startAt')::timestamptz = $2::timestamptz
           AND c.occurred_at BETWEEN $3::timestamptz - ${PAIR_WINDOW} AND $3::timestamptz + ${PAIR_WINDOW}`,
      [shopId, slot.startAt, contact.occurredAt, contact.id]);
      return carded ? duplicate : this.registrationCard(client, shopId, contact, slot, 'naver_confirmed_no_name');
    }
    // 신청 카드를 수락해 이미 넣은 예약이면 같은 예약이다(#386 리뷰) — 예약에 열쇠가 없어 아래 열쇠 비교로는 못 알아본다.
    // ASSUMPTION: 이름·시각이 같은 수락 예약이 둘 이상이면 어느 것인지 모르므로 지금처럼 진행한다(겹침 → 등록 카드).
    const { found, accepted } = await this.targets(client, shopId, slot, true);
    if (found.length === 1 && accepted) return duplicate;
    const { rows: [shop] } = await client.query<{ on: boolean }>('SELECT naver_confirmed_auto_apply AS on FROM crm.shop WHERE id = $1', [shopId]);
    const key = naverBookingKey(this.secret, shopId, slot.name, slot.startAt, slot.menu);
    if (!shop?.on) {
      const { rowCount } = await client.query(`SELECT 1 FROM crm.appointment WHERE shop_id = $1 AND naver_booking_key = $2 AND status NOT IN ('voided', 'cancelled')`, [shopId, key]);
      if (rowCount) return duplicate;
      // 같은 예약의 대기 카드(이름 없는 확정이 먼저 온 것·같은 이름의 신청)는 이름 있는 카드 한 장으로 바꾼다(N-R3과 같은 대체).
      await this.supersedeRequests(client, shopId, slot, contact.occurredAt);
      return this.registrationCard(client, shopId, contact, slot, 'naver_switch_off');
    }
    const menu = await this.menuOf(client, shopId, slot.menu);
    const saved = await this.appointments.createNaverGuest(client, shopId, {
      start: new Date(slot.startAt), durationMin: menu.durationMin, menuId: menu.menuId, guestName: slot.name, bookingKey: key, contactId: contact.id,
    });
    if (saved.status === 'duplicate') return duplicate;
    if (saved.status !== 'created') return this.registrationCard(client, shopId, contact, slot, `naver_${saved.status}`);

    await this.supersedeRequests(client, shopId, slot);
    await this.customerLinkCard(client, shopId, contact, saved.id, slot);
    await this.judged(client, shopId, contact, 'card', 'naver_confirmed');
    await recordFlowEvent(client, shopId, contact.traceId, { eventType: 'appointment.auto_applied', resultCode: 'created' }, {
      actor: 'agent', channel: 'naver', contactId: contact.id, target: { kind: 'appointment', id: saved.id }, reasonCode: 'naver_confirmed',
    });
    return { status: 'structured', filterReason: null, code: 'naver_confirmed' };
  }

  /** N-R10: 열쇠 또는 (이름, 시각)으로 살아 있는 네이버 예약이 하나면 취소한다. 여럿이거나 이름을 고쳐 수락한 예약이면 취소 카드, 없으면 맥락. */
  private async cancelled(client: PoolClient, shopId: string, contact: LoadedContact, slot: Slot): Promise<End> {
    const { found, sure } = await this.targets(client, shopId, slot, true);
    const one = found.length === 1 && sure ? found[0]! : null;
    if (one) {
      await this.appointments.cancelFromNaver(client, shopId, one.appointmentId, one.version);
      await this.judged(client, shopId, contact, 'card', 'naver_cancelled');
      await recordFlowEvent(client, shopId, contact.traceId, { eventType: 'appointment.auto_applied', resultCode: 'cancelled' }, {
        actor: 'agent', channel: 'naver', contactId: contact.id, target: { kind: 'appointment', id: one.appointmentId }, reasonCode: 'naver_cancelled',
      });
      return { status: 'structured', filterReason: null, code: 'naver_cancelled' };
    }
    if (found.length === 0) {
      // ASSUMPTION: 취소할 예약을 못 찾으면(캘린더에 없던 예약) 카드 없이 맥락으로 둔다. 원장이 할 일이 없다.
      return { status: 'context', filterReason: null, code: 'naver_cancel_no_target' };
    }
    return this.changeCancelCard(client, shopId, contact, slot, 'booking_cancel', found);
  }

  /** 변경 알림에는 새 시각만 있다(옛 시각은 읽지 않음). 같은 이름의 앞으로의 네이버 예약을 대상·후보로 변경 카드. */
  private async changed(client: PoolClient, shopId: string, contact: LoadedContact, slot: Slot): Promise<End> {
    const { found } = await this.targets(client, shopId, slot, false);
    if (found.length === 0) return this.registrationCard(client, shopId, contact, slot, 'naver_change_no_target');
    // 대상이 하나이고 이미 새 시각이며 시술도 다르지 않으면(시각을 고쳐 수락한 뒤 원장이 네이버를 맞춘 경우, D-186) 반영할 것이 없다.
    // 후보가 여럿이면 어느 예약의 변경인지 모르므로 지금처럼 카드(#397 리뷰).
    // ASSUMPTION: 길이는 알림에 없어 비교하지 않는다. 시술은 한쪽이라도 모르면 다르지 않다고 본다.
    // 그 예약의 naver_time_mismatch 후속 카드는 건드리지 않는다(정본 미정).
    const only = found.length === 1 ? found[0]! : null;
    if (only?.startAt === new Date(slot.startAt).toISOString()) {
      const { menuId } = await this.menuOf(client, shopId, slot.menu);
      if (menuId === null || only.menuId === null || only.menuId === menuId) return { status: 'ignored', filterReason: 'naver_duplicate', code: 'naver_duplicate' };
    }
    return this.changeCancelCard(client, shopId, contact, slot, 'booking_change', found);
  }

  /**
   * 취소·확정(같은 시각)·변경(앞으로의 예약) 알림의 대상 예약. 세 알림이 같은 조건을 쓰도록 여기서만 찾는다(#383 리뷰).
   * - 확실(sure): 열쇠, 손님 칸 이름(guest_name), 이어진 고객 이름. 신청 카드를 수락한 예약은 열쇠·guest_name이 비어 고객 이름으로 찾는다(리허설 F4).
   * - 그 밖: 원장이 이름을 고쳐 수락한 예약 — 그 예약을 만든 네이버 등록 카드의 이름으로 찾는다. 자동으로 취소하지 않는다.
   * accepted: 찾은 예약이 모두 원장이 카드를 수락해 넣은 것(자동 등록이 남기는 열쇠가 없다).
   */
  private async targets(client: PoolClient, shopId: string, slot: Slot, sameStart: boolean): Promise<{ found: ChangeCancelPayload['candidates']; sure: boolean; accepted: boolean }> {
    const key = slot.name === null ? null : naverBookingKey(this.secret, shopId, slot.name, slot.startAt, slot.menu);
    const { rows } = await client.query<{ appointmentId: string; version: number; startAt: Date; durationMin: number; status: string; menuId: string | null; sure: boolean; accepted: boolean }>(`
      SELECT * FROM (
        SELECT a.id AS "appointmentId", a.version, a.start_at AS "startAt", a.duration_min AS "durationMin", a.status, a.menu_id AS "menuId",
               a.naver_booking_key IS NULL AS accepted,
               coalesce(a.naver_booking_key = $5::bytea OR a.guest_name = $2::text OR c.name = $2::text, false) AS sure,
               EXISTS (SELECT 1 FROM crm.action_cards k JOIN crm.inbound_contact ic ON ic.shop_id = k.shop_id AND ic.id = k.contact_id
                        WHERE k.shop_id = $1 AND k.kind = 'booking_registration' AND ic.channel = 'naver' AND k.payload->>'customerName' = $2::text
                          AND k.outcome_final_ref->>'kind' = 'appointment' AND k.outcome_final_ref->>'id' = a.id::text) AS carded
          FROM crm.appointment a LEFT JOIN crm.customer c ON c.shop_id = a.shop_id AND c.id = a.customer_id
         WHERE a.shop_id = $1 AND a.created_source = 'naver' AND a.status = 'scheduled'
           AND (CASE WHEN $3 THEN a.start_at = $4 ELSE a.start_at >= clock_timestamp() END)
      ) x WHERE sure OR carded ORDER BY "startAt", "appointmentId" LIMIT 5`, [shopId, slot.name, sameStart, slot.startAt, key]);
    return { found: rows.map((r) => ({ appointmentId: r.appointmentId, version: r.version, startAt: r.startAt.toISOString(), durationMin: r.durationMin, status: r.status, menuId: r.menuId })), sure: rows.every((r) => r.sure), accepted: rows.every((r) => r.accepted) };
  }

  private async changeCancelCard(
    client: PoolClient, shopId: string, contact: LoadedContact, slot: Slot, kind: ChangeCancelPayload['kind'], candidates: ChangeCancelPayload['candidates'],
  ): Promise<End> {
    const one = candidates.length === 1 ? candidates[0]! : null;
    const menu = kind === 'booking_change' ? await this.menuOf(client, shopId, slot.menu) : null;
    const payload: ChangeCancelPayload = {
      kind, summary: kind === 'booking_cancel' ? '네이버에서 예약이 취소됐어요' : '네이버에서 예약이 변경됐어요', receivedAt: contact.occurredAt.toISOString(),
      customerPhone: null, target: one, candidates: one ? [] : candidates,
      startAt: kind === 'booking_change' ? slot.startAt : null, durationMin: menu?.durationMin ?? null, menuId: menu?.menuId ?? null,
      menuText: menu?.menuText ?? null, menuCheck: menu?.menuCheck ?? false, timeCheck: null,
    };
    const expires = changeCancelExpiresAt({
      kind, target: one && { ...one, startAt: new Date(one.startAt) }, candidates: payload.candidates.map((c) => ({ ...c, startAt: new Date(c.startAt) })),
      startAt: payload.startAt === null ? null : new Date(payload.startAt), durationMin: payload.durationMin, menuId: payload.menuId, timeCheck: null,
    });
    const { rows: [card] } = await client.query<{ id: string }>(`
      INSERT INTO crm.action_cards (shop_id, kind, contact_id, payload, expires_at, priority_rank, available_at, target_appointment_id, target_seen_version)
      VALUES ($1, $2, $3, $4, $5, 0, clock_timestamp(), $6, $7)
      ON CONFLICT (shop_id, contact_id, (coalesce(payload->>'actionKey', ''))) WHERE contact_id IS NOT NULL AND status = 'pending' DO NOTHING
      RETURNING id`, [shopId, kind, contact.id, payload, expires, one?.appointmentId ?? null, one?.version ?? null]);
    if (card) await this.cardCreated(client, shopId, contact, card.id, `naver_${kind}`);
    return { status: 'structured', filterReason: null, code: `naver_${kind}` };
  }

  private async registrationCard(client: PoolClient, shopId: string, contact: LoadedContact, slot: Slot | null, code: string): Promise<End> {
    const menu = slot === null ? null : await this.menuOf(client, shopId, slot.menu);
    const payload: HomeCardPayload = {
      kind: 'booking_registration', summary: slot === null ? '네이버 알림 — 내용을 확인해 주세요' : '네이버 예약', receivedAt: contact.occurredAt.toISOString(),
      customerName: slot?.name ?? null, customerPhone: null, startAt: slot?.startAt ?? null, durationMin: menu?.durationMin ?? null,
      menuId: menu?.menuId ?? null, menuText: menu?.menuText ?? null, menuCheck: menu?.menuCheck ?? false, timeCheck: null,
    };
    const card = await createHomeCard(client, shopId, { contactId: contact.id, payload });
    if (card.created) await this.cardCreated(client, shopId, contact, card.id, code);
    return { status: 'structured', filterReason: null, code };
  }

  /**
   * N-R3: 같은 예약(같은 시작 시각, 이름이 같거나 없음)의 대기 네이버 등록 카드를 닫는다(superseded, 행위자 agent).
   * near를 주면 이름 없는 카드는 그 시각 5분 안에 받은 것만 같은 예약으로 본다(카드로만 남는 자동 반영 OFF 경로).
   */
  private async supersedeRequests(client: PoolClient, shopId: string, slot: Slot, near: Date | null = null): Promise<void> {
    const { rows } = await client.query<{ id: string; contact_id: string }>(`
      UPDATE crm.action_cards a SET status = 'dismissed', dismiss_reason = 'superseded', resolved_at = clock_timestamp()
        FROM crm.inbound_contact c
       WHERE a.shop_id = $1 AND a.status = 'pending' AND a.kind = 'booking_registration'
         AND c.shop_id = a.shop_id AND c.id = a.contact_id AND c.channel = 'naver'
         AND a.payload->>'startAt' IS NOT NULL AND (a.payload->>'startAt')::timestamptz = $2::timestamptz
         AND (a.payload->>'customerName' = $3 OR (a.payload->>'customerName' IS NULL
              AND ($4::timestamptz IS NULL OR c.occurred_at BETWEEN $4::timestamptz - ${PAIR_WINDOW} AND $4::timestamptz + ${PAIR_WINDOW})))
      RETURNING a.id, a.contact_id`, [shopId, slot.startAt, slot.name, near]);
    for (const old of rows) {
      await recordCardOutcome(client, shopId, { cardId: old.id, cardKind: 'booking', outcome: 'superseded', actor: 'agent', contactId: old.contact_id, channel: 'naver' });
    }
  }

  /**
   * N-R6: 누구인지 묻는 카드 한 장(058 customer_link — 예약 칸 필수, 만료 = 예약 시각 + 24시간).
   * 같은 이름의 고객(숨긴 고객 빼고, 5명까지)을 후보로 둔다. 고객을 새로 만들지 않는다.
   * ASSUMPTION: 카드 목록·고르기 API(#297 나5)는 다음 PR. 지금은 카드 줄만 남는다.
   */
  private async customerLinkCard(client: PoolClient, shopId: string, contact: LoadedContact, appointmentId: string, slot: Slot): Promise<void> {
    const { rows: candidates } = await client.query<{ id: string }>(`
      SELECT id FROM crm.customer WHERE shop_id = $1 AND name = $2 AND active ORDER BY id LIMIT 5`, [shopId, slot.name]);
    const { rows: [card] } = await client.query<{ id: string }>(`
      INSERT INTO crm.action_cards (shop_id, kind, contact_id, appointment_id, appointment_version, payload, expires_at, priority_rank, available_at)
      SELECT $1, 'customer_link', $2, a.id, a.version, $4, a.start_at + interval '${LINK_TTL_MS / HOUR} hours', 0, clock_timestamp()
        FROM crm.appointment a WHERE a.shop_id = $1 AND a.id = $3
      RETURNING id`,
    [shopId, contact.id, appointmentId, {
      kind: 'customer_link', summary: '네이버 예약이 캘린더에 들어갔어요. 누구인지 골라 주세요', receivedAt: contact.occurredAt.toISOString(),
      candidateCustomerIds: candidates.map((c) => c.id),
    }]);
    await this.cardCreated(client, shopId, contact, card!.id, 'naver_confirmed');
  }

  private async menuOf(client: PoolClient, shopId: string, text: string | null) {
    const { rows } = await client.query<{ id: string; name: string; aliases: string[]; default_duration_min: number | null }>(`
      SELECT id, name, aliases, default_duration_min FROM crm.menu WHERE shop_id = $1 AND active ORDER BY created_at, id`, [shopId]);
    const matched = matchMenu(text, rows.map((m) => ({ id: m.id, name: m.name, aliases: m.aliases })));
    const duration = rows.find((m) => m.id === matched.menuId)?.default_duration_min ?? null;
    return { ...matched, durationMin: duration ?? DEFAULT_DURATION_MIN };
  }

  private async cardCreated(client: PoolClient, shopId: string, contact: LoadedContact, cardId: string, code: string) {
    await this.judged(client, shopId, contact, 'card', code);
    return recordFlowEvent(client, shopId, contact.traceId, { eventType: 'card.created', resultCode: 'created' }, {
      actor: 'agent', channel: 'naver', contactId: contact.id, target: { kind: 'action_card', id: cardId },
    });
  }

  private async finish(client: PoolClient, shopId: string, contact: LoadedContact, end: End): Promise<void> {
    const now = this.now();
    await client.query(`
      UPDATE crm.inbound_contact SET status = $3, filter_reason = $4, judged_at = $5, purge_due_at = $6, lease_until = NULL, next_attempt_at = NULL
       WHERE shop_id = $1 AND id = $2 AND status = 'received'`,
    // 카드·예약이 된 알림은 카드가 닫힐 때까지 지우지 않는다(판정 작업자와 같음). 나머지는 판정 뒤 72시간(DEC-214).
    [shopId, contact.id, end.status, end.filterReason, now, end.status === 'structured' ? null : new Date(now.getTime() + 72 * HOUR)]);
    await this.judged(client, shopId, contact, end.status === 'structured' ? 'card' : 'no_card', end.code);
  }

  /**
   * 판정 사건(judgment.completed)은 그 연락의 카드·자동 반영 사건보다 먼저 한 번만 남긴다 — 기록이 받음 → 판정 → 카드 순서로 읽힌다(A10 L-R2).
   * 카드를 쓰는 곳이 쓰기 직전에 부르고, 아무 사건도 없던 길은 finish가 부른다.
   */
  private async judged(client: PoolClient, shopId: string, contact: LoadedContact, resultCode: 'card' | 'no_card', code: string): Promise<void> {
    if (this.logged.has(contact.id)) return;
    this.logged.add(contact.id);
    await recordFlowEvent(client, shopId, contact.traceId, { eventType: 'judgment.completed', resultCode }, {
      actor: 'agent', channel: 'naver', contactId: contact.id, target: { kind: 'contact', id: contact.id }, reasonCode: code, ruleVersion: 'naver-rules-1',
    });
  }
}
