// #297 나5 손님 묻기 카드(customer_link) 답 — POST /api/actions/{id}/link-customer (A8 N-R6, AC-NAV-11).
// - existing: 예약에 그 고객을 잇는다. 예약 수정(PATCH customerId)과 같은 도메인 함수라 번호가 있으면 사전 안내가 잡힌다(전날 20:00, D-39).
//   확정 문자는 없다(결정 2-3 — 본문에 sendConfirmation을 넣지 않는다). 고객을 이으면 059 트리거가 guest_name을 비운다.
// - create: 손 입력 고객 등록과 같은 검사(CustomerService.create)로 만든 뒤 잇는다.
// - later: 아무것도 바꾸지 않는다. 카드는 대기로 남아 이어서 답할 수 있다 — 닫으면 그 예약에 고객을 이을 길이 없어진다.
// 고객을 이으면 카드를 resolved로 닫는다. ASSUMPTION: 손님 묻기 카드 결과는 수락률 숫자(M12)에 넣지 않는다(예약 카드가 아니다).
import type { LinkCustomerRequest, LinkCustomerResult } from '@bv/contracts';
import type { PoolClient } from 'pg';
import { versionConflict, type AppointmentM1Service } from '../appointments-m1/appointment-m1.service';
import { ApiError } from '../common/api-error';
import { idempotentWrite, type WriteRequest, type WriteResponse } from '../common/idempotent-write';
import type { OwnerSurface } from '../common/owner-shop.guard';
import { lockShopWrites } from '../common/shop-lock';
import { invalid, UUID, type CustomerService } from '../customers/customer.service';
import type { DatabaseService } from '../database.service';

export function linkCustomer(
  database: DatabaseService, services: { appointments: AppointmentM1Service; customers: CustomerService },
  shopId: string, cardId: string, request: WriteRequest & { ownerSurface?: OwnerSurface }, response: WriteResponse,
) {
  const source = request.ownerSurface === 'app' ? 'app_manual' : 'web_manual';
  return idempotentWrite(database, shopId, request, response, 200, (client) => answer(client, services, shopId, cardId, readBody(request.body), source));
}

async function answer(
  client: PoolClient, { appointments, customers }: { appointments: AppointmentM1Service; customers: CustomerService },
  shopId: string, cardId: string, body: LinkCustomerRequest, source: 'app_manual' | 'web_manual',
): Promise<LinkCustomerResult> {
  if (!UUID.test(cardId) || cardId.length !== 36) throw notFound();
  await lockShopWrites(client, shopId);
  const { rows: [card] } = await client.query<{ status: string; version: number; appointment_id: string }>(`
    SELECT status, version, appointment_id FROM crm.action_cards WHERE shop_id = $1 AND id = $2 AND kind = 'customer_link' FOR UPDATE`, [shopId, cardId]);
  if (!card) throw notFound();
  if (card.version !== body.cardVersion) throw versionConflict(card.version);
  if (card.status !== 'pending') throw transition('NOT_PENDING');
  const { rows: [appointment] } = await client.query<{ version: number; customer_id: string | null; status: string }>(`
    SELECT version, customer_id, status FROM crm.appointment WHERE shop_id = $1 AND id = $2 FOR UPDATE`, [shopId, card.appointment_id]);
  if (!appointment || appointment.customer_id !== null || appointment.status !== 'scheduled') throw transition('TARGET_CHANGED');

  if (body.choice.kind === 'later') return { outcome: 'later', customerId: null, appointmentId: card.appointment_id, appointmentVersion: appointment.version };
  const customerId = body.choice.kind === 'existing' ? body.choice.customerId
    : (await customers.create(client, shopId, { name: body.choice.name, phone: body.choice.phone }, source)).id;
  const saved = await appointments.update(client, shopId, card.appointment_id, { version: appointment.version, customerId });
  await client.query(`
    UPDATE crm.action_cards SET status = 'resolved', resolved_at = clock_timestamp()
     WHERE shop_id = $1 AND id = $2 AND status = 'pending'`, [shopId, cardId]);
  return { outcome: 'linked', customerId, appointmentId: card.appointment_id, appointmentVersion: saved.version };
}

function readBody(input: unknown): LinkCustomerRequest {
  const fail = (field: string, code = 'INVALID_VALUE') => invalid([{ field, code }]);
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw fail('', 'INVALID_TYPE');
  const body = input as Record<string, unknown>;
  const extra = Object.keys(body).find((k) => k !== 'cardVersion' && k !== 'choice');
  if (extra) throw fail(extra, 'NOT_ALLOWED');
  if (!Number.isInteger(body.cardVersion) || (body.cardVersion as number) < 1) throw fail('cardVersion');
  const choice = body.choice as Record<string, unknown> | null;
  if (typeof choice !== 'object' || choice === null || Array.isArray(choice)) throw fail('choice', 'INVALID_TYPE');
  const allowed = { existing: ['kind', 'customerId'], create: ['kind', 'name', 'phone'], later: ['kind'] }[choice.kind as string];
  if (!allowed) throw fail('choice.kind');
  const unknown = Object.keys(choice).find((k) => !allowed.includes(k));
  if (unknown) throw fail(`choice.${unknown}`, 'NOT_ALLOWED');
  const cardVersion = body.cardVersion as number;
  if (choice.kind === 'later') return { cardVersion, choice: { kind: 'later' } };
  if (choice.kind === 'existing') {
    if (typeof choice.customerId !== 'string' || !UUID.test(choice.customerId)) throw fail('choice.customerId', 'INVALID_ID');
    return { cardVersion, choice: { kind: 'existing', customerId: choice.customerId.toLowerCase() } };
  }
  if (typeof choice.name !== 'string') throw fail('choice.name', 'REQUIRED');
  if (choice.phone !== null && typeof choice.phone !== 'string') throw fail('choice.phone', 'INVALID_TYPE');
  return { cardVersion, choice: { kind: 'create', name: choice.name, phone: choice.phone as string | null } };
}

function notFound() { return new ApiError(404, 'NOT_FOUND', '카드를 찾을 수 없습니다.'); }
function transition(reason: 'NOT_PENDING' | 'TARGET_CHANGED') {
  return new ApiError(409, 'INVALID_TRANSITION', reason === 'NOT_PENDING' ? '이미 처리한 카드예요. 목록을 새로 불러와 주세요.' : '그사이 예약이 바뀌었어요. 목록을 새로 불러와 주세요.', { reason });
}
