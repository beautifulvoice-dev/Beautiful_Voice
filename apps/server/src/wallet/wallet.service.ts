import {
  applyEntryEdit, deductCancelDeadline, normalizePassName, signedDeltaFor, validateDeductCancel, validateEntryPatch, validateManualEntry,
  validatePassIssue, validatePassPatch, type EntryLabel, type UnitType,
} from '@bv/wallet';
import type { DeductCancelWarning } from '@bv/contracts';
import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { invalid, notFound, UUID, versionConflict } from '../appointments-m1/appointment-m1.service';
import { recordFlowEvent } from '../common/action-log';
import { ApiError } from '../common/api-error';
import { lockShopWrites } from '../common/shop-lock';
import type { SourceChannel } from '../common/source-channel';
import { cancelPostVisitForCycle, entryRevised } from './deduct-cancel-sms';

// 공통 지갑 함수(설계 13 §2·§6, D3·D4·D6). 웹 수동 기록·CSV 이관·S6 완료 차감이 모두 여기로 들어온다.
// 모든 함수는 호출자의 매장 트랜잭션(withShop의 client)을 받는다. 쓰기는 먼저 lockShopWrites를 잡고(같은 트랜잭션에서
// 다시 잡아도 되는 잠금이라 S6·CSV가 이미 잡았어도 안전하다) 그 뒤 필요한 행을 FOR UPDATE로 잠근다.
// 잔액은 저장하지 않고 삭제 표시가 없는 원장 행의 합계로 계산한다. 음수도 그대로 돌려준다.

/** 어느 지갑 항목인가: 선불금(원) 또는 고객의 횟수권 하나. */
export type WalletItem = { unitType: 'amount' } | { unitType: 'sessions'; passId: string };

export interface WalletEntryRecord {
  id: string;
  customerId: string;
  unitType: UnitType;
  passId: string | null;
  label: EntryLabel;
  signedDelta: number;
  appointmentId: string | null;
  cycleSeq: number | null;
  reversesEntryId: string | null;
  cancellableUntil: string | null;
  memo: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  /** 이 거래를 적용한 직후 해당 항목의 잔액(원) 또는 잔여 횟수. */
  balanceAfter: number;
}

export interface CustomerPassRecord {
  id: string;
  customerId: string;
  name: string;
  menuId: string | null;
  menuName: string | null;
  remainingSessions: number;
  isPrimary: boolean;
  isActive: boolean;
  version: number;
}

/** 서버 내부 호출(CSV 등)용 횟수권 발급. 웹 입력은 validatePassIssue를 거쳐 menuId가 항상 있다. */
export interface PassIssue {
  customerId: string;
  name: string;
  menuId: string | null;
  sessions: number;
  isPrimary: boolean;
}

/** S7 CSV 횟수권 이관. 잔여 횟수는 0·음수도 받는다(명세 §9-5). */
export interface PassImport {
  customerId: string;
  name: string;
  menuId: string | null;
  /** 장부의 잔여 횟수. 0이면 거래 없이 횟수권만, 음수(외상)는 부호를 그대로 남긴다. */
  remaining: number;
  /**
   * 생략하면 그 고객에게 보이는 대표 횟수권이 없을 때만 대표로 둔다.
   * ASSUMPTION: 명세 §9에 이관 횟수권의 대표 규칙이 없다. S6 차감은 메뉴가 안 맞으면 대표 횟수권을 쓰므로 대표가 비지 않게 한다.
   */
  isPrimary?: boolean;
}

/** S6 완료 카드 승인 차감. 예약·완료 회차당 한 번만 기록된다. */
export interface CompletionDeduction {
  customerId: string;
  appointmentId: string;
  cycleSeq: number;
  item: WalletItem;
  /** 양수 크기(원 또는 횟수). 부호는 여기서 정한다. */
  value: number;
}

interface EntryWrite {
  customerId: string;
  item: WalletItem;
  label: EntryLabel;
  signedDelta: number;
  appointmentId?: string;
  cycleSeq?: number;
  reversesEntryId?: string;
  memo?: string | null;
}

const ENTRY_COLUMNS = `id, customer_id, unit_type, pass_id, label, signed_delta, appointment_id, cycle_seq, reverses_entry_id, memo, version, created_at, updated_at`;
/** 거래(e)와 함께 읽는 상태: 이 차감을 되돌린 차감취소 거래, 금액·횟수·종류를 고친 적이 있는지(D-138. 메모만 고친 것은 아니다, D-156). */
const ENTRY_STATE = `${ENTRY_COLUMNS},
  (SELECT c.id FROM crm.wallet_entry c WHERE c.shop_id = e.shop_id AND c.reverses_entry_id = e.id) AS cancel_id,
  ${entryRevised('e')} AS edited`;

@Injectable()
export class WalletService {
  /** 웹 결제·차감 기록(POST /api/wallet-entries 본문). 종류는 payment·deduct만, 부호는 서버가 정한다. */
  async recordManual(client: PoolClient, shopId: string, input: unknown): Promise<WalletEntryRecord> {
    const parsed = validateManualEntry(input);
    if (!parsed.ok) throw invalid(parsed.errors);
    const { customerId, unitType, passId, label, value, memo } = parsed.value;
    const item: WalletItem = unitType === 'sessions' ? { unitType, passId: passId! } : { unitType };
    return this.write(client, shopId, { customerId, item, label, signedDelta: signedDeltaFor(label, value)!, memo });
  }

  /** 웹 횟수권 구매·발급(POST /api/passes 본문). */
  async issuePassFromWeb(client: PoolClient, shopId: string, input: unknown): Promise<CustomerPassRecord> {
    const parsed = validatePassIssue(input);
    if (!parsed.ok) throw invalid(parsed.errors);
    return this.issuePass(client, shopId, parsed.value);
  }

  /**
   * 횟수권 행 + 첫 payment +N회를 호출자 트랜잭션 안에서 함께 기록한다(어느 쪽이 실패하면 함께 되돌아간다).
   * 선불금은 건드리지 않는다(구매 금액은 지갑 거래가 아니다, 설계 13 §3).
   */
  async issuePass(client: PoolClient, shopId: string, pass: PassIssue): Promise<CustomerPassRecord> {
    if (signedDeltaFor('payment', pass.sessions) === null) throw invalid([{ field: 'sessions', code: 'INVALID_VALUE' }]);
    const passId = await this.createPass(client, shopId, pass, pass.isPrimary);
    await this.write(client, shopId, {
      customerId: pass.customerId, item: { unitType: 'sessions', passId }, label: 'payment', signedDelta: pass.sessions,
    });
    return (await findPass(client, shopId, passId))!;
  }

  /**
   * S7 CSV 횟수권 이관(D3). 횟수권 행을 만들고 잔여 횟수를 opening_balance(장부에서 옮김) 한 건으로 남긴다.
   * 0이면 거래 없이 횟수권만, 음수는 부호 그대로. 웹 API에는 열지 않는 서버 내부 함수다(웹은 opening_balance를 지정할 수 없다).
   * 같은 CSV 재업로드의 중복 방지는 S7 가져오기 멱등이 맡는다. 선불잔액은 recordOpeningBalance(item: amount)를 쓴다.
   */
  async importPass(client: PoolClient, shopId: string, pass: PassImport): Promise<CustomerPassRecord> {
    if (pass.remaining !== 0 && signedDeltaFor('opening_balance', pass.remaining) === null) {
      throw invalid([{ field: 'remaining', code: 'INVALID_VALUE' }]);
    }
    const name = typeof pass.name === 'string' ? normalizePassName(pass.name) : null;
    if (name === null) throw invalid([{ field: 'name', code: 'REQUIRED' }]);
    await lockShopWrites(client, shopId);
    let isPrimary = pass.isPrimary;
    if (isPrimary === undefined) {
      const { rowCount } = await client.query(
        'SELECT 1 FROM crm.customer_pass WHERE shop_id = $1 AND customer_id = $2 AND is_primary AND is_active FOR UPDATE',
        [shopId, pass.customerId]);
      isPrimary = !rowCount;
    }
    const passId = await this.createPass(client, shopId, { ...pass, name }, isPrimary);
    await this.recordOpeningBalance(client, shopId, {
      customerId: pass.customerId, item: { unitType: 'sessions', passId }, value: pass.remaining,
    });
    return (await findPass(client, shopId, passId))!;
  }

  /** 횟수권 행만 만든다. 메뉴를 연결하면 발급 당시 메뉴 이름을 남기고, 새 대표면 같은 고객의 기존 활성 대표를 먼저 내린다. */
  private async createPass(
    client: PoolClient, shopId: string, pass: { customerId: string; name: string; menuId: string | null }, isPrimary: boolean,
  ): Promise<string> {
    await lockShopWrites(client, shopId);
    await requireCustomer(client, shopId, pass.customerId);
    let menuName: string | null = null;
    if (pass.menuId !== null) {
      const { rows: [menu] } = await client.query<{ name: string }>(
        'SELECT name FROM crm.menu WHERE shop_id = $1 AND id = $2', [shopId, pass.menuId]);
      if (!menu) throw invalid([{ field: 'menuId', code: 'NOT_FOUND' }]);
      menuName = menu.name;
    }
    if (isPrimary) {
      await client.query(
        'UPDATE crm.customer_pass SET is_primary = false WHERE shop_id = $1 AND customer_id = $2 AND is_primary AND is_active',
        [shopId, pass.customerId]);
    }
    const { rows: [row] } = await client.query<{ id: string }>(
      `INSERT INTO crm.customer_pass (shop_id, customer_id, name, menu_id, menu_name_snapshot, is_primary)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [shopId, pass.customerId, pass.name, pass.menuId, menuName, isPrimary]);
    return row!.id;
  }

  /**
   * S6 완료 카드 승인 차감(D4). 예약이 같은 고객의 것인지 확인하고, 같은 예약·회차의 활성 차감이 이미 있으면 409.
   * 돌려주는 balanceAfter가 사후 문자에 쓸 확정 잔액·잔여 횟수다.
   * ASSUMPTION: 현재 완료 회차(cycleSeq)가 맞는지는 S6가 카드·예약 상태로 확인한다(회차 칸은 S6에서 추가).
   * 중복은 부분 유일 인덱스로도 막히지만, 그 오류는 호출자 트랜잭션을 깨뜨리므로 잠금 안에서 먼저 확인한다.
   */
  async deductForCompletion(client: PoolClient, shopId: string, deduction: CompletionDeduction): Promise<WalletEntryRecord> {
    const signedDelta = signedDeltaFor('deduct', deduction.value);
    if (signedDelta === null) throw invalid([{ field: 'value', code: 'INVALID_VALUE' }]);
    if (!Number.isInteger(deduction.cycleSeq) || deduction.cycleSeq < 1) throw invalid([{ field: 'cycleSeq', code: 'INVALID_VALUE' }]);
    await lockShopWrites(client, shopId);
    const { rows: [appointment] } = await client.query<{ customer_id: string }>(
      'SELECT customer_id FROM crm.appointment WHERE shop_id = $1 AND id = $2 FOR UPDATE', [shopId, deduction.appointmentId]);
    if (!appointment || appointment.customer_id !== deduction.customerId) {
      throw invalid([{ field: 'appointmentId', code: 'NOT_FOUND' }]);
    }
    const { rowCount } = await client.query(
      `SELECT 1 FROM crm.wallet_entry
        WHERE shop_id = $1 AND appointment_id = $2 AND cycle_seq = $3 AND label = 'deduct' AND deleted_at IS NULL`,
      [shopId, deduction.appointmentId, deduction.cycleSeq]);
    if (rowCount) {
      throw new ApiError(409, 'COMPLETION_ALREADY_DEDUCTED', '이 예약의 완료 차감이 이미 기록되었습니다.');
    }
    return this.write(client, shopId, {
      customerId: deduction.customerId, item: deduction.item, label: 'deduct', signedDelta,
      appointmentId: deduction.appointmentId, cycleSeq: deduction.cycleSeq,
    });
  }

  /**
   * F02-a 완료 카드 차감취소(설계 18, D-71·D-79). 원래 차감은 그대로 두고 같은 크기의 deduct_cancel 하나를 건다.
   * 고객·단위·횟수권·금액·예약·회차는 원래 행에서 복사한다(완료 되돌리기·미리보기의 순차감 계산이 appointment_id로 묶는다).
   * 판정 순서: 404 → 422(완료 차감 아님) → 409 버전 → 409 이미 취소 → 409 고친 차감(D-138) → 409 24시간 지남.
   * 사후 문자 처리는 호출자가 같은 트랜잭션에서 한다.
   */
  async cancelDeduction(client: PoolClient, shopId: string, entryId: string, input: unknown): Promise<WalletEntryRecord> {
    if (!UUID.test(entryId)) throw notFound('거래를 찾을 수 없습니다.');
    const parsed = validateDeductCancel(input);
    if (!parsed.ok) throw invalid(parsed.errors);
    // 매장 쓰기 잠금이 순서를 정하고(고치기·지움도 같은 잠금), 두 번째 취소는 부분 유일 인덱스가 막는다.
    await lockShopWrites(client, shopId);
    const { rows: [original] } = await client.query<EntryStateRow & { within_window: boolean }>(
      `SELECT ${ENTRY_STATE}, clock_timestamp() < e.created_at + interval '24 hours' AS within_window
         FROM crm.wallet_entry e WHERE e.shop_id = $1 AND e.id = $2 AND e.deleted_at IS NULL`, [shopId, entryId]);
    if (!original) throw notFound('거래를 찾을 수 없습니다.');
    if (original.label !== 'deduct' || original.appointment_id === null || original.cycle_seq === null) {
      throw new ApiError(422, 'DEDUCT_NOT_CANCELLABLE', '완료 카드로 한 차감만 취소할 수 있습니다.');
    }
    if (original.version !== parsed.value.version) throw versionConflict(original.version);
    if (original.cancel_id) {
      throw new ApiError(409, 'DEDUCT_ALREADY_CANCELLED', '이미 취소된 차감입니다.', { cancelEntryId: original.cancel_id });
    }
    if (original.edited) throw new ApiError(409, 'DEDUCT_EDITED', '고친 차감은 취소할 수 없습니다.');
    if (!original.within_window) {
      throw new ApiError(409, 'DEDUCT_CANCEL_EXPIRED', '차감 후 24시간이 지나 취소할 수 없습니다.',
        { cancellableUntil: deductCancelDeadline(original.created_at).toISOString() });
    }
    return this.write(client, shopId, {
      customerId: original.customer_id, item: itemOf(original), label: 'deduct_cancel', signedDelta: -original.signed_delta,
      appointmentId: original.appointment_id, cycleSeq: original.cycle_seq, reversesEntryId: original.id,
    });
  }

  /**
   * 잘못 넣은 거래 고치기·지움 표시(D-138, M6-R16). 원장 세션 컨트롤러만 부른다 — 에이전트 도구·AI 경로에는 열지 않는다
   * (절대 규칙 3: AI는 기존 지갑 거래를 고치거나 지우지 못한다. conventions 테스트가 호출자를 고정한다).
   * 판정 순서: 404(경로의 고객에게 없는 거래·지운 거래) → 422 본문 → 409 버전 → 422 고칠 수 없는 거래·못 바꾸는 종류.
   * 바뀐 값이 없으면 저장하지 않는다(version 그대로, 경고 없음). 변경 전후는 event_log wallet_revision 줄(영구)에, 행동 기록에는 참조만 남긴다.
   * 완료 카드 차감이면 같은 트랜잭션에서 그 회차의 안 나간 사후 문자를 취소하고 결과를 warnings로 돌려준다(D-151).
   * 메모만 고친 수정은 이력만 남긴다 — 차감취소를 막지 않고 사후 문자도 건드리지 않는다(D-156).
   */
  async patchEntry(
    client: PoolClient, shopId: string, actor: { userId: string; channel: SourceChannel }, customerId: string, entryId: string, input: unknown,
  ): Promise<WalletEntryRecord & { warnings: DeductCancelWarning[] }> {
    if (!UUID.test(customerId) || !UUID.test(entryId)) throw notFound('거래를 찾을 수 없습니다.');
    const parsed = validateEntryPatch(input);
    if (!parsed.ok) throw invalid(parsed.errors);
    await lockShopWrites(client, shopId);
    const { rows: [current] } = await client.query<EntryStateRow>(
      `SELECT ${ENTRY_STATE} FROM crm.wallet_entry e
        WHERE e.shop_id = $1 AND e.customer_id = $2 AND e.id = $3 AND e.deleted_at IS NULL`, [shopId, customerId, entryId]);
    if (!current) throw notFound('거래를 찾을 수 없습니다.');
    if (current.version !== parsed.value.version) throw versionConflict(current.version);
    // D-149: 차감취소 거래와 이미 취소된 차감은 고치기·지움을 막는다 — 한쪽만 바뀌면 잔액과 사후 문자 판정이 어긋난다.
    if (current.label === 'deduct_cancel' || current.cancel_id) throw invalid([{ field: 'entryId', code: 'NOT_ALLOWED' }]);

    const voided = parsed.value.voided;
    let change: { set: string; values: unknown[] };
    if (voided) {
      // to_jsonb(e)는 고치기 전 행이다 — 지우기 직전 모습을 행에도 남긴다(017의 삭제 칸).
      change = { set: 'deleted_at = clock_timestamp(), deleted_by = $3, before_delete_snapshot_json = to_jsonb(e)', values: [actor.userId] };
    } else {
      const next = applyEntryEdit(
        { label: current.label, signedDelta: current.signed_delta, memo: current.memo, appointmentId: current.appointment_id }, parsed.value);
      if (!next.ok) throw invalid(next.errors);
      if (!next.value.changed) {
        return { ...this.patched(current, await this.balance(client, shopId, customerId, itemOf(current)), current.edited), warnings: [] };
      }
      change = { set: 'label = $3, signed_delta = $4, memo = $5', values: [next.value.label, next.value.signedDelta, next.value.memo] };
    }
    const { rows } = await client.query<EntryRow>(
      `UPDATE crm.wallet_entry e SET ${change.set} WHERE e.shop_id = $1 AND e.id = $2 RETURNING ${ENTRY_COLUMNS}`,
      [shopId, entryId, ...change.values]);
    const saved = rows[0]!;
    const { rows: [revision] } = await client.query<{ value_changed: boolean }>(
      // 고친 내역은 공통 기록에 영구 보관한다(053). 순서(seq)는 거래마다 1부터, 같은 순서는 고유 인덱스가 막는다.
      `INSERT INTO crm.event_log (shop_id, trace_id, event_type, result_code, actor, target_kind, target_id, expires_at, detail)
       SELECT $1::uuid, gen_random_uuid(), 'wallet_revision', $3::text, 'owner', 'wallet_entry', $2::uuid, NULL,
              jsonb_build_object('seq', coalesce(max((detail->>'seq')::integer), 0) + 1, 'before', $4::jsonb, 'after', $5::jsonb,
                                 'actor_id', $6::uuid)
         FROM crm.event_log WHERE shop_id = $1::uuid AND event_type = 'wallet_revision' AND target_id = $2::uuid
       RETURNING value_changed`,
      [shopId, entryId, voided ? 'void' : 'edit', revisionValues(current), { ...revisionValues(saved), ...(voided ? { voided: true } : {}) }, actor.userId]);
    // 완료 카드 차감이면 그 카드의 trace에 잇는다(카드가 예약·회차를 가리킨다). 손으로 넣은 거래는 거래 id가 trace다.
    const { rows: [card] } = await client.query<{ id: string }>(
      `SELECT id FROM crm.action_cards WHERE shop_id = $1 AND appointment_id = $2 AND cycle_seq = $3 AND kind = 'completion_cycle'`,
      [shopId, saved.appointment_id, saved.cycle_seq]);
    // 참조의 id는 DB가 돌려준 소문자 값을 쓴다(행동 기록 CHECK는 소문자 UUID만 받는다).
    const ref = (version: number) => ({ kind: 'wallet_entry' as const, id: saved.id, version });
    const event = voided ? { eventType: 'wallet.entry_voided', resultCode: 'voided' } as const : { eventType: 'wallet.entry_edited', resultCode: 'edited' } as const;
    await recordFlowEvent(client, shopId, card?.id ?? saved.id, event,
      { actor: 'owner', channel: actor.channel, target: ref(saved.version), before: ref(current.version), after: ref(saved.version) });
    // D-151: 저장된 차감 값으로 만든 사후 문자는 이제 틀린 안내다 — 차감취소(D-119)와 같게 안 나간 문자를 취소하고 원장에게 알린다.
    const valueChanged = revision!.value_changed;
    const warnings = valueChanged && saved.label === 'deduct' && saved.appointment_id !== null
      ? await cancelPostVisitForCycle(client, shopId, saved.appointment_id, saved.cycle_seq!, event.eventType) : [];
    return { ...this.patched(saved, await this.balance(client, shopId, customerId, itemOf(saved)), current.edited || valueChanged), warnings };
  }

  /**
   * 대표 횟수권 바꾸기·횟수권 지우기(rev.3.1 §4.3.1·§4.3.2, M6-R14·ST-M6-28). 원장 세션 컨트롤러만 부른다(conventions 테스트가 고정).
   * 판정 순서: 404(경로의 고객에게 없는·이미 지운 횟수권) → 422 본문 → 409 버전 → 409 PASS_IN_USE(지우기: 남은 거래가 있음).
   * 대표 고르기: 같은 고객의 지금 대표를 같은 저장에서 내린다(고객당 대표 최대 1개, 017 유일 인덱스). 이미 대표면 저장하지 않는다.
   * 지우기: 행을 지우지 않고 숨긴다(is_active = false) — 지움 표시한 거래가 이 횟수권을 가리키고 있어도 이력이 남는다.
   *   지움 표시하지 않은 거래가 하나라도 있으면(다 써서 0회여도) 막는다. 지갑 거래는 고치거나 지우지 않는다.
   *   지운 것이 대표였으면 남은 횟수권 중 먼저 발급된 것을 대표로 올린다(완료 차감·문자 {횟수권 이름}이 대표를 쓴다).
   */
  async patchPass(
    client: PoolClient, shopId: string, actor: { channel: SourceChannel }, customerId: string, passId: string, input: unknown,
  ): Promise<CustomerPassRecord> {
    if (!UUID.test(customerId) || !UUID.test(passId)) throw notFound('횟수권을 찾을 수 없습니다.');
    const parsed = validatePassPatch(input);
    if (!parsed.ok) throw invalid(parsed.errors);
    await lockShopWrites(client, shopId);
    const { rows: [current] } = await client.query<{ id: string; is_primary: boolean; version: number }>(
      `SELECT id, is_primary, version FROM crm.customer_pass
        WHERE shop_id = $1 AND customer_id = $2 AND id = $3 AND is_active FOR UPDATE`, [shopId, customerId, passId]);
    if (!current) throw notFound('횟수권을 찾을 수 없습니다.');
    if (current.version !== parsed.value.version) throw versionConflict(current.version);

    const ref = { kind: 'customer' as const, id: customerId };
    if ('isPrimary' in parsed.value) {
      if (current.is_primary) return (await findPass(client, shopId, current.id))!;
      await client.query(
        'UPDATE crm.customer_pass SET is_primary = false WHERE shop_id = $1 AND customer_id = $2 AND is_primary AND is_active',
        [shopId, customerId]);
      await client.query('UPDATE crm.customer_pass SET is_primary = true WHERE shop_id = $1 AND id = $2', [shopId, current.id]);
      // 횟수권은 행동 기록의 대상 종류에 없어 고객을 대상으로, 횟수권 id를 trace로 남긴다(이름·번호는 넣지 않는다).
      await recordFlowEvent(client, shopId, current.id, { eventType: 'wallet.pass_primary_set', resultCode: 'set' },
        { actor: 'owner', channel: actor.channel, target: ref });
      return (await findPass(client, shopId, current.id))!;
    }

    const { rowCount: live } = await client.query(
      'SELECT 1 FROM crm.wallet_entry WHERE shop_id = $1 AND customer_id = $2 AND pass_id = $3 AND deleted_at IS NULL LIMIT 1',
      [shopId, customerId, current.id]);
    if (live) throw new ApiError(409, 'PASS_IN_USE', '거래가 남은 횟수권은 지울 수 없어요.');
    await client.query('UPDATE crm.customer_pass SET is_active = false, is_primary = false WHERE shop_id = $1 AND id = $2',
      [shopId, current.id]);
    if (current.is_primary) {
      await client.query(
        `UPDATE crm.customer_pass SET is_primary = true WHERE shop_id = $1 AND id = (
           SELECT id FROM crm.customer_pass WHERE shop_id = $1 AND customer_id = $2 AND is_active ORDER BY created_at, id LIMIT 1)`,
        [shopId, customerId]);
    }
    await recordFlowEvent(client, shopId, current.id, { eventType: 'wallet.pass_hidden', resultCode: 'hidden' },
      { actor: 'owner', channel: actor.channel, target: ref });
    return (await findPass(client, shopId, current.id))!;
  }

  /** 값을 고친 적이 있는 차감은 차감취소가 막힌다(cancellableUntil = null). */
  private patched(row: EntryRow, balanceAfter: number, edited: boolean): WalletEntryRecord {
    const entry = toEntry(row, balanceAfter);
    return edited ? { ...entry, cancellableUntil: null } : entry;
  }

  /**
   * S7 CSV 이관(D3). 부호를 그대로 보존하고, 0이면 거래를 만들지 않고 null을 돌려준다.
   * 같은 CSV 재업로드의 중복 방지는 S7의 가져오기 멱등에서 맡는다.
   */
  async recordOpeningBalance(
    client: PoolClient, shopId: string, opening: { customerId: string; item: WalletItem; value: number; memo?: string | null },
  ): Promise<WalletEntryRecord | null> {
    if (opening.value === 0) return null;
    const signedDelta = signedDeltaFor('opening_balance', opening.value);
    if (signedDelta === null) throw invalid([{ field: 'value', code: 'INVALID_VALUE' }]);
    return this.write(client, shopId, { customerId: opening.customerId, item: opening.item, label: 'opening_balance', signedDelta, memo: opening.memo });
  }

  /** 선불 잔액 또는 횟수권 잔여 횟수. 거래가 없으면 0, 음수 그대로. */
  async balance(client: PoolClient, shopId: string, customerId: string, item: WalletItem): Promise<number> {
    const { rows: [row] } = await client.query<{ total: string }>(
      `SELECT coalesce(sum(signed_delta), 0)::bigint AS total FROM crm.wallet_entry
        WHERE shop_id = $1 AND customer_id = $2 AND unit_type = $3 AND pass_id IS NOT DISTINCT FROM $4 AND deleted_at IS NULL`,
      [shopId, customerId, item.unitType, item.unitType === 'sessions' ? item.passId : null]);
    return Number(row!.total);
  }

  private async write(client: PoolClient, shopId: string, entry: EntryWrite): Promise<WalletEntryRecord> {
    await lockShopWrites(client, shopId);
    await requireCustomer(client, shopId, entry.customerId);
    const passId = entry.item.unitType === 'sessions' ? entry.item.passId : null;
    if (passId !== null) {
      const { rowCount } = await client.query(
        // 지운(숨긴) 횟수권에는 새 거래를 남기지 않는다 — 화면에 없는 횟수권의 잔액이 생긴다.
        'SELECT 1 FROM crm.customer_pass WHERE shop_id = $1 AND customer_id = $2 AND id = $3 AND is_active FOR UPDATE',
        [shopId, entry.customerId, passId]);
      if (!rowCount) throw invalid([{ field: 'passId', code: 'NOT_FOUND' }]);
    }
    const { rows: [row] } = await client.query<EntryRow>(
      `INSERT INTO crm.wallet_entry
         (shop_id, customer_id, unit_type, pass_id, label, signed_delta, appointment_id, cycle_seq, reverses_entry_id, memo)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING ${ENTRY_COLUMNS}`,
      [shopId, entry.customerId, entry.item.unitType, passId, entry.label, entry.signedDelta,
        entry.appointmentId ?? null, entry.cycleSeq ?? null, entry.reversesEntryId ?? null, entry.memo ?? null]);
    return toEntry(row!, await this.balance(client, shopId, entry.customerId, entry.item));
  }
}

async function requireCustomer(client: PoolClient, shopId: string, customerId: string): Promise<void> {
  const { rowCount } = await client.query('SELECT 1 FROM crm.customer WHERE shop_id = $1 AND id = $2', [shopId, customerId]);
  if (!rowCount) throw invalid([{ field: 'customerId', code: 'NOT_FOUND' }]);
}

async function findPass(client: PoolClient, shopId: string, id: string): Promise<CustomerPassRecord | null> {
  const { rows: [row] } = await client.query<{
    id: string; customer_id: string; name: string; menu_id: string | null; menu_name_snapshot: string | null;
    remaining: string; is_primary: boolean; is_active: boolean; version: number;
  }>(
    `SELECT p.id, p.customer_id, p.name, p.menu_id, p.menu_name_snapshot, p.is_primary, p.is_active, p.version,
            (SELECT coalesce(sum(e.signed_delta), 0)::bigint FROM crm.wallet_entry e
              WHERE e.shop_id = p.shop_id AND e.customer_id = p.customer_id AND e.pass_id = p.id AND e.deleted_at IS NULL) AS remaining
       FROM crm.customer_pass p WHERE p.shop_id = $1 AND p.id = $2`, [shopId, id]);
  if (!row) return null;
  return {
    id: row.id, customerId: row.customer_id, name: row.name, menuId: row.menu_id, menuName: row.menu_name_snapshot,
    remainingSessions: Number(row.remaining), isPrimary: row.is_primary, isActive: row.is_active, version: row.version,
  };
}

interface EntryRow {
  id: string; customer_id: string; unit_type: UnitType; pass_id: string | null; label: EntryLabel; signed_delta: number;
  appointment_id: string | null; cycle_seq: number | null; reverses_entry_id: string | null; memo: string | null; version: number;
  created_at: Date; updated_at: Date;
}
type EntryStateRow = EntryRow & { cancel_id: string | null; edited: boolean };

function itemOf(row: EntryRow): WalletItem {
  return row.unit_type === 'sessions' ? { unitType: 'sessions', passId: row.pass_id! } : { unitType: 'amount' };
}

/** 변경 전후로 남기는 값(053 event_log wallet_revision의 detail). */
function revisionValues(row: EntryRow) {
  return { label: row.label, signedDelta: row.signed_delta, memo: row.memo, version: row.version };
}

/** 방금 기록한 행이라 아직 취소되지 않았다 — 완료 차감이면 마감 시각, 아니면 null. */
function toEntry(row: EntryRow, balanceAfter: number): WalletEntryRecord {
  return {
    id: row.id, customerId: row.customer_id, unitType: row.unit_type, passId: row.pass_id, label: row.label,
    signedDelta: row.signed_delta, appointmentId: row.appointment_id, cycleSeq: row.cycle_seq,
    reversesEntryId: row.reverses_entry_id,
    cancellableUntil: row.label === 'deduct' && row.appointment_id !== null ? deductCancelDeadline(row.created_at).toISOString() : null,
    memo: row.memo, version: row.version, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(), balanceAfter,
  };
}
