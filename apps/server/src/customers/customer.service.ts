import type { Customer, CustomerListItem, Page, SameNameCheckResponse } from '@bv/contracts';
import {
  applyPatch, type CustomerPatch as PatchValues, type CustomerValues, nameKey, normalizePhone, phoneKindOf, validateCustomerPatch,
  validateNewCustomer,
} from '@bv/customers';
import { changeActive } from '@bv/customers/activation';
import { checkSameName } from '@bv/customers/duplicates';
import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ApiError } from '../common/api-error';
import { decodeCursor, parseLimit, toPage } from '../common/pagination';
import { lockShopWrites } from '../common/shop-lock';
import type { SourceChannel } from '../common/source-channel';
import { contentOf, insertNote } from './customer-notes.service';
import { CustomerSmsSync } from './customer-sms-sync';

// 고객 등록·검색·수정·동명이인(BEA-172). 검사·정규화는 @bv/customers(#38) — 웹·음성과 같은 규칙(절대 규칙 4).
// 모든 쿼리는 withShop 트랜잭션 안 + shop_id 조건(절대 규칙 5). version·updated_at은 DB 트리거가 올린다(#43 010).
// 고객 이름·전화는 개인정보다 — 오류 메시지·details·로그에 넣지 않는다(절대 규칙 8).
// rev.3.1 §4.1 1번호 1고객: 번호를 쓰는 등록·수정은 매장 쓰기 잠금 안에서 같은 번호를 찾아 409 PHONE_IN_USE(설계 D3·D4·D11).
// DB UNIQUE(016 customer_shop_phone_key)가 마지막 방어다.
@Injectable()
export class CustomerService {
  constructor(private readonly smsSync: CustomerSmsSync) {}

  /**
   * 검색(정본 M6-R11, ST-M6-20): 이름 일부 · 초성 · 번호 뒷자리 4자리 이상 · 동네. 이름과 동네는 띄어쓰기·대소문자 무시 부분 일치.
   * 초성은 검색어가 한글 자음(ㄱ~ㅎ)만일 때 이름의 초성 줄(055 crm.hangul_initials)에서 부분 일치.
   * 번호는 숫자 4자리 이상이면 뒷자리 일치, 전체 번호면 등록과 같은 normalizePhone으로 맞춘다("+82 10-…"로 찾아도 됨).
   * 순서(rev.3.1 §4.1.5 가중치): 이름 1 → 초성 2 → 번호 3 → 동네 4, 같은 순위는 이름순. 여러 갈래로 걸리면 가장 높은 순위로 한 번.
   * 검색어가 없으면 이름순. keyset 커서 — 검색 중이면 순위를 커서에 넣는다("순위|이름").
   * 인덱스 없이 매장 고객을 훑는다 — 1인 매장 규모(수백~수천 명)에서 충분. 커지면 name_key·초성 생성 칸 + pg_trgm(스키마 변경).
   * active=true|false면 그 상태만 돌려준다(숨긴 고객 보기가 쪽마다 비지 않게). 없으면 includeInactive를 따른다.
   * 줄마다 선불 잔액·대표 횟수권을 같은 쿼리에서 읽는다(디자인 목록 줄, 줄마다 지갑 요청 없음). 고른 쪽(limit+1줄)에만 계산한다.
   */
  async list(
    client: PoolClient, shopId: string,
    query: { q?: string; includeInactive?: string; active?: string; cursor?: string; limit?: string },
  ): Promise<Page<CustomerListItem>> {
    const limit = parseLimit(query.limit);
    if (query.active !== undefined && query.active !== 'true' && query.active !== 'false') {
      throw new ApiError(400, 'INVALID_ACTIVE', '고객 목록 필터를 확인해 주세요.');
    }
    const active = query.active === undefined ? null : query.active === 'true';
    const q = typeof query.q === 'string' ? query.q.trim() : '';
    const searching = q !== '';
    const cursor = decodeCursor(query.cursor);
    const invalidCursor = () => new ApiError(400, 'INVALID_CURSOR', '다음 목록을 찾지 못했어요. 목록을 새로 불러와 주세요.');
    if (cursor && (typeof cursor.v !== 'string' || !UUID.test(cursor.id))) throw invalidCursor();
    // 검색 중 커서는 "순위|이름". 검색어 없는 커서는 예전처럼 이름만.
    const after = cursor === null ? null : searching ? /^([1-4])\|([\s\S]*)$/.exec(cursor.v as string) : null;
    if (cursor && searching && !after) throw invalidCursor();

    const key = searching ? `%${escapeLike(nameKey(q))}%` : null;
    const compact = q.replace(/\s/gu, '');
    const initials = /^[ㄱ-ㅎ]+$/u.test(compact) ? `%${compact}%` : null;
    const full = searching ? normalizePhone(q) : null;
    const digits = q.normalize('NFKC').replace(/\D/g, '');
    const exactPhone = full?.ok ? full.phone : null;
    const tailPhone = digits.length >= 4 ? `%${digits}` : null;
    const { rows } = await client.query<CustomerRow & WalletColumns & { rank: number }>(
      `SELECT page.*, ${WALLET_COLUMNS} FROM (SELECT * FROM (
         SELECT ${COLUMNS},
           CASE WHEN $3::text IS NULL THEN 0
                WHEN ${NAME_KEY_SQL} LIKE $3 ESCAPE '\\' THEN 1
                WHEN $9::text IS NOT NULL AND crm.hangul_initials(name) LIKE $9 THEN 2
                WHEN phone = $10 OR phone LIKE $4 THEN 3
                WHEN ${NEIGHBORHOOD_KEY_SQL} LIKE $3 ESCAPE '\\' THEN 4
           END AS rank
         FROM crm.customer
        WHERE shop_id = $1
          AND (CASE WHEN $8::boolean IS NULL THEN active OR $2 ELSE active = $8 END)
       ) found
       WHERE rank IS NOT NULL
         AND ($5::text IS NULL OR (rank, name COLLATE "C", id) > ($11::int, $5::text COLLATE "C", $6::uuid))
       ORDER BY rank, name COLLATE "C", id
       LIMIT $7) page
       ORDER BY rank, name COLLATE "C", id`,
      [shopId, query.includeInactive === 'true', key, tailPhone, cursor === null ? null : after ? after[2] : cursor.v,
        cursor?.id ?? null, limit + 1, active, initials, exactPhone, after ? Number(after[1]) : 0]);
    const page = toPage(rows, limit, (c) => ({ v: searching ? `${c.rank}|${c.name}` : c.name, id: c.id }));
    // 순위는 정렬·커서에만 쓰고 응답에는 넣지 않는다(toCustomer는 줄을 그대로 펼친다).
    const items = page.items.map(({ rank, prepaidBalance, primaryPass, ...row }) => {
      void rank;
      return { ...toCustomer(row), prepaidBalance: Number(prepaidBalance), primaryPass };
    });
    return { items, nextCursor: page.nextCursor };
  }

  async get(client: PoolClient, shopId: string, customerId: string): Promise<Customer> {
    if (!UUID.test(customerId)) throw notFound();
    // 비활성 고객도 읽힌다 — 예약·지갑 기록은 남는다(결정 R30).
    const { rows: [row] } = await client.query<CustomerRow>(`SELECT ${COLUMNS} FROM crm.customer WHERE shop_id = $1 AND id = $2`, [shopId, customerId]);
    if (!row) throw notFound();
    return toCustomer(row);
  }

  /** 이름만 있어도 등록된다. 동명이인은 막지 않는다 — 화면이 먼저 sameNameCheck로 묻는다. 같은 번호는 409(rev.3.1 AC-MS-09). */
  async create(client: PoolClient, shopId: string, input: unknown, source: SourceChannel): Promise<Customer> {
    const body = objectOf(input);
    const typeErrors: FieldError[] = [];
    const checked = validateNewCustomer({
      name: textOf(body, 'name', typeErrors) ?? '',
      phone: textOf(body, 'phone', typeErrors), memo: textOf(body, 'memo', typeErrors),
      birthdate: textOf(body, 'birthdate', typeErrors), address: textOf(body, 'address', typeErrors),
      neighborhood: textOf(body, 'neighborhood', typeErrors),
    });
    // 등록 화면 "특이사항"은 첫 기록(설계 D8). 비었거나 없으면 기록을 만들지 않는다.
    const firstNote = body.firstNote === undefined || body.firstNote === null
      || (typeof body.firstNote === 'string' && body.firstNote.trim() === '') ? null : contentOf(body, 'firstNote');
    if (typeErrors.length > 0 || !checked.ok) throw invalid([...typeErrors, ...(checked.ok ? [] : checked.errors)]);
    const v = checked.value;
    if (v.phone !== null) await this.refuseTakenPhone(client, shopId, v.phone, null);
    // 출처는 서버가 정한다(M12-R8, 설계 22 D8): 손 입력은 인증 종류로 web_manual/app_manual. 첫 기록도 같은 출처.
    const row = await insertCustomer(client, shopId, v, source);
    // 같은 트랜잭션: 등록이 거부되면 첫 기록도 남지 않는다.
    if (firstNote !== null) await insertNote(client, shopId, row.id, firstNote, source);
    return toCustomer(row);
  }

  /**
   * 같은 이름(nameKey) 고객 후보. 저장하지 않고 병합도 하지 않는다(PD-50).
   * 비활성 고객도 넣고 active로 알린다 → 새로 등록하기 전에 되살리기를 권할 수 있다(설계 D3, S4).
   */
  async sameNameCheck(client: PoolClient, shopId: string, input: unknown): Promise<SameNameCheckResponse> {
    const body = objectOf(input);
    const typeErrors: FieldError[] = [];
    const checked = validateNewCustomer({ name: textOf(body, 'name', typeErrors) ?? '', phone: textOf(body, 'phone', typeErrors) });
    if (typeErrors.length > 0 || !checked.ok) throw invalid([...typeErrors, ...(checked.ok ? [] : checked.errors)]);
    const excludeId = typeof body.excludeId === 'string' && UUID.test(body.excludeId) ? body.excludeId : undefined;
    const { rows } = await client.query<{ id: string; name: string; phone: string | null; active: boolean }>(
      `SELECT id, name, phone, active FROM crm.customer WHERE shop_id = $1 AND ${NAME_KEY_SQL} = $2 ORDER BY created_at, id`,
      [shopId, nameKey(checked.value.name)]);
    const active = new Map(rows.map((r) => [r.id, r.active]));
    const result = checkSameName({ id: excludeId, name: checked.value.name, phone: checked.value.phone }, rows);
    return { needsReview: result.needsReview, candidates: result.candidates.map((c) => ({ ...c, active: active.get(c.customerId)! })) };
  }

  /**
   * 보낸 칸만 바꾼다(null = 비우기, 이름은 비울 수 없음). 행을 잠그고 받은 version을 확인해
   * 두 화면에서 같은 고객을 고치면 뒤의 저장을 409로 거부한다(BEA-172 수용 기준).
   * 바뀐 값이 없으면 저장하지 않고 지금 값을 돌려준다 — version이 오르지 않는다(설계 D5).
   * active(숨김·되살리기)·smsOptOut(수신 거부)도 여기서 바꾼다(api-rules R2). 여러 칸을 바꿔도 UPDATE 한 번이라 version은 1만 오른다.
   */
  async update(client: PoolClient, shopId: string, customerId: string, input: unknown): Promise<Customer> {
    const body = objectOf(input);
    // 번호·수신 거부를 보낸 수정은 행 잠금 전에 매장 잠금부터(shop-lock 규칙) — 문자·카드 행을 건드린다.
    // 거꾸로 잡으면 예약 저장(매장 잠금 → 고객 FK 잠금)과 서로 기다릴 수 있다.
    if (body.phone !== undefined || body.smsOptOut !== undefined) await lockShopWrites(client, shopId);
    const current = await this.lock(client, shopId, customerId, body.version);
    const typeErrors: FieldError[] = [];
    for (const field of ['active', 'smsOptOut'] as const) {
      if (body[field] !== undefined && typeof body[field] !== 'boolean') typeErrors.push({ field, code: 'INVALID_BOOLEAN' });
    }
    const patch: PatchValues = {};
    for (const field of FIELDS) {
      if (body[field] === undefined) continue;
      const value = textOf(body, field, typeErrors);
      if (field === 'name') patch.name = value ?? '';
      else patch[field] = value;
    }
    const checked = validateCustomerPatch(patch);
    if (typeErrors.length > 0 || !checked.ok) throw invalid([...typeErrors, ...(checked.ok ? [] : checked.errors)]);
    const before: CustomerValues = {
      name: current.name, phone: current.phone, memo: current.memo, birthdate: current.birthdate, address: current.address,
      neighborhood: current.neighborhood,
    };
    const after = applyPatch(before, checked.value);
    // 숨김은 삭제가 아니다 — 고객 행만 바꾸고 예약·지갑은 그대로(결정 R30·S4). 이미 그 상태면 바뀐 칸이 아니다(PATCH 규칙).
    const active = typeof body.active === 'boolean' ? body.active : current.active;
    const smsOptOut = typeof body.smsOptOut === 'boolean' ? body.smsOptOut : current.smsOptOut;
    const activeChanged = active !== current.active;
    const optOutChanged = smsOptOut !== current.smsOptOut;
    if (FIELDS.every((f) => (after[f] ?? null) === (before[f] ?? null)) && !activeChanged && !optOutChanged) return toCustomer(current);
    // 번호가 바뀔 때만 검사한다 — 자기 번호 그대로이거나 비우는 수정은 걸리지 않는다.
    if (after.phone !== null && after.phone !== before.phone) await this.refuseTakenPhone(client, shopId, after.phone, customerId);
    const { rows: [row] } = await client.query<CustomerRow>(
      `UPDATE crm.customer SET name = $3, phone = $4, notes = $5, birthdate = $6, address = $7, neighborhood = $8,
              active = $9, deactivated_at = CASE WHEN NOT $10 THEN deactivated_at WHEN $9 THEN NULL ELSE now() END, sms_opt_out = $11
        WHERE shop_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
      [shopId, customerId, after.name, after.phone, after.memo, after.birthdate ?? null, after.address ?? null,
        after.neighborhood ?? null, active, activeChanged, smsOptOut]).catch(phoneRace);
    // 수신 거부를 켜면 대기 문자 취소·미승인 문자 카드 무효(설계 D5). 번호 정리보다 먼저 한다 — 같은 요청에 번호도 오면
    // 대기 문자가 phone_changed로 먼저 취소돼, 나중에 거부를 끄고 번호를 또 바꿀 때 [다시 보내기] 후보로 되살아나기 때문이다(#210 리뷰).
    // 이렇게 하면 뒤의 번호 정리는 취소할 대기 문자가 없고, 다시 보내기·사전 안내 다시 만들기도 수신 거부를 보고 멈춘다.
    if (optOutChanged && smsOptOut) {
      await this.smsSync.cancelPendingSms(client, shopId, customerId, 'sms_opt_out');
      await this.smsSync.invalidateSmsCards(client, shopId, customerId, 'sms_opt_out');
    }
    // 번호가 바뀌면 옛 번호로 잡힌 문자·카드를 정리하고 사전 안내를 새 번호로 다시 만든다(명세 §4.1, 설계 D9). 같은 트랜잭션.
    if (after.phone !== before.phone) {
      await this.smsSync.cancelPendingSms(client, shopId, customerId, 'phone_changed');
      await this.smsSync.invalidateSmsCards(client, shopId, customerId, 'phone_changed');
      await this.smsSync.reissueApprovedPostVisit(client, shopId, customerId);
      await this.smsSync.resyncPreVisit(client, shopId, customerId);
    } else if (optOutChanged && !smsOptOut) {
      // 수신 거부를 끄면 앞으로 예약의 사전 안내를 다시 만든다. 번호도 바뀌었으면 위에서 이미 다시 만들었다.
      await this.smsSync.resyncPreVisit(client, shopId, customerId);
    }
    return toCustomer(row!);
  }

  /**
   * 비활성화(삭제 대신)·재활성화(BEA-173, 결정 R30·S4). **고객 행만 바꾼다** — 예약·지갑은 건드리지 않아
   * 예약이 자동 취소되지 않고(AC-CRM-4) 기록·잔액이 그대로 보인다. 이미 그 상태면 409 NO_CHANGE.
   * deprecated: 옛 PUT …/active 전용. 새 호출은 PATCH { active }(update). 앱이 쓰지 않는 것을 확인한 뒤 지운다.
   */
  async setActive(client: PoolClient, shopId: string, customerId: string, input: unknown): Promise<Customer> {
    const body = objectOf(input);
    const current = await this.lock(client, shopId, customerId, body.version);
    if (typeof body.active !== 'boolean') throw invalid([{ field: 'active', code: 'INVALID_BOOLEAN' }]);
    const deactivatedAt = current.deactivatedAt === null ? null : new Date(current.deactivatedAt);
    const change = changeActive({ active: current.active, deactivatedAt }, body.active, new Date());
    if (!change.ok) throw new ApiError(409, 'NO_CHANGE', body.active ? '이미 활성 고객입니다.' : '이미 비활성 고객입니다.');
    // 시각은 DB 시계로 남긴다(서버마다 시계가 조금씩 달라도 created_at·updated_at과 같은 기준).
    const { rows: [row] } = await client.query<CustomerRow>(
      `UPDATE crm.customer SET active = $3, deactivated_at = CASE WHEN $3 THEN NULL ELSE now() END
        WHERE shop_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
      [shopId, customerId, change.value.active]);
    return toCustomer(row!);
  }

  /**
   * 문자 수신 거부 켜기·끄기(rev.3.1 §4.1, 설계 D5). 켜면 같은 저장 안에서 대기 문자 취소·미승인 문자 카드 무효,
   * 끄면 앞으로 예약의 사전 안내를 다시 만든다 — 발송함·홈 카드에 "보낼 예정" 거짓 상태가 남지 않게.
   * 문자 쪽이 실패하면 수신 거부 저장까지 되돌아간다. 이미 그 상태면 409 NO_CHANGE.
   * deprecated: 옛 PUT …/sms-opt-out 전용. 새 호출은 PATCH { smsOptOut }(update).
   */
  async setSmsOptOut(client: PoolClient, shopId: string, customerId: string, input: unknown): Promise<Customer> {
    const body = objectOf(input);
    // 문자·카드 행을 건드리므로 행 잠금 전에 매장 잠금부터(shop-lock 규칙).
    await lockShopWrites(client, shopId);
    const current = await this.lock(client, shopId, customerId, body.version);
    if (typeof body.smsOptOut !== 'boolean') throw invalid([{ field: 'smsOptOut', code: 'INVALID_BOOLEAN' }]);
    if (current.smsOptOut === body.smsOptOut) {
      throw new ApiError(409, 'NO_CHANGE', body.smsOptOut ? '이미 수신 거부 고객입니다.' : '이미 수신 허용 고객입니다.');
    }
    const { rows: [row] } = await client.query<CustomerRow>(
      `UPDATE crm.customer SET sms_opt_out = $3 WHERE shop_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
      [shopId, customerId, body.smsOptOut]);
    if (body.smsOptOut) {
      await this.smsSync.cancelPendingSms(client, shopId, customerId, 'sms_opt_out');
      await this.smsSync.invalidateSmsCards(client, shopId, customerId, 'sms_opt_out');
    } else {
      await this.smsSync.resyncPreVisit(client, shopId, customerId);
    }
    return toCustomer(row!);
  }

  /**
   * 같은 매장에 이 번호를 쓰는 다른 고객(숨김 포함)이 있으면 409 PHONE_IN_USE {customerId, active}.
   * 매장 쓰기 잠금을 먼저 잡아, 동시에 온 두 요청 중 뒤의 것도 앞의 결과를 보고 기존 고객 id를 받는다(설계 D11).
   */
  protected async refuseTakenPhone(client: PoolClient, shopId: string, phone: string, selfId: string | null): Promise<void> {
    await lockShopWrites(client, shopId);
    const { rows: [taken] } = await client.query<{ id: string; active: boolean }>(
      `SELECT id, active FROM crm.customer WHERE shop_id = $1 AND phone = $2 AND ($3::uuid IS NULL OR id <> $3::uuid)`,
      [shopId, phone, selfId]);
    if (taken) throw phoneInUse({ customerId: taken.id, active: taken.active });
  }

  /** 고칠 행을 잠그고(FOR UPDATE) 가져온다. 없으면 404, 받은 version이 지금 값과 다르면 409 {currentVersion}. */
  protected async lock(client: PoolClient, shopId: string, customerId: string, version: unknown): Promise<CustomerRow> {
    if (!Number.isInteger(version) || (version as number) < 1) throw invalid([{ field: 'version', code: 'REQUIRED' }]);
    if (!UUID.test(customerId)) throw notFound();
    const { rows: [row] } = await client.query<CustomerRow>(
      `SELECT ${COLUMNS} FROM crm.customer WHERE shop_id = $1 AND id = $2 FOR UPDATE`, [shopId, customerId]);
    if (!row) throw notFound();
    if (row.version !== version) {
      throw new ApiError(409, 'VERSION_CONFLICT', '다른 곳에서 먼저 고쳤어요. 새로 불러와 주세요.', { currentVersion: row.version });
    }
    return row;
  }
}

/**
 * 검사를 마친 고객 값 한 줄을 넣는다 — 웹 등록과 CSV 가져오기(S7)가 같은 INSERT를 쓴다(절대 규칙 4).
 * 같은 번호 검사·매장 쓰기 잠금은 부르는 쪽이 먼저 한다. 잠금을 우회한 쓰기와 부딪히면 DB UNIQUE가 409로 막는다.
 */
export async function insertCustomer(
  client: PoolClient, shopId: string, v: CustomerValues, source: SourceChannel,
): Promise<CustomerRow> {
  const { rows: [row] } = await client.query<CustomerRow>(
    `INSERT INTO crm.customer (shop_id, name, phone, notes, birthdate, address, neighborhood, created_source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${COLUMNS}`,
    [shopId, v.name, v.phone, v.memo, v.birthdate ?? null, v.address ?? null, v.neighborhood ?? null, source]).catch(phoneRace);
  return row!;
}

// 계약 memo ↔ DB notes. date는 ::text로(서버 시간대 때문에 하루 밀리지 않게).
export const COLUMNS = `id, version, created_at AS "createdAt", updated_at AS "updatedAt", name, phone, notes AS memo,
  birthdate::text AS birthdate, address, neighborhood, active, deactivated_at AS "deactivatedAt", sms_opt_out AS "smsOptOut"`;

/** DB 행 → 응답. phoneKind는 저장하지 않고 번호로 계산한다(@bv/customers phoneKindOf — 화면·음성과 같은 규칙). */
// 목록 줄 지갑 요약(지갑 요약 walletSummary와 같은 기준): 지움 표시 거래는 빼고(D-150) 음수 잔액은 그대로(M6-R14).
// 대표 횟수권은 보이는 것 중 is_primary 하나(017 유일 인덱스). page = 목록 쿼리의 고른 쪽, $1 = 매장.
const WALLET_COLUMNS = `(SELECT coalesce(sum(e.signed_delta), 0)::bigint FROM crm.wallet_entry e
    WHERE e.shop_id = $1 AND e.customer_id = page.id AND e.unit_type = 'amount' AND e.deleted_at IS NULL) AS "prepaidBalance",
  (SELECT jsonb_build_object('name', p.name, 'remainingSessions', (SELECT coalesce(sum(e.signed_delta), 0) FROM crm.wallet_entry e
      WHERE e.shop_id = p.shop_id AND e.customer_id = p.customer_id AND e.pass_id = p.id AND e.deleted_at IS NULL))
    FROM crm.customer_pass p
    WHERE p.shop_id = $1 AND p.customer_id = page.id AND p.is_primary AND p.is_active) AS "primaryPass"`;
type WalletColumns = { prepaidBalance: string; primaryPass: CustomerListItem['primaryPass'] };
type CustomerRow = Omit<Customer, 'phoneKind'>;
function toCustomer(row: CustomerRow): Customer {
  return { ...row, phoneKind: phoneKindOf(row.phone) };
}
// @bv/customers nameKey와 같은 규칙: 공백을 모두 지우고 소문자.
const NAME_KEY_SQL = `regexp_replace(lower(name), '\\s', '', 'g')`;
const NEIGHBORHOOD_KEY_SQL = `regexp_replace(lower(coalesce(neighborhood, '')), '\\s', '', 'g')`;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FIELDS = ['name', 'phone', 'memo', 'birthdate', 'address', 'neighborhood'] as const;

type FieldError = { field: string; code: string };

function objectOf(input: unknown): Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
}

/** 글·null·빠짐만 받는다. 숫자 같은 값은 조용히 바꾸지 않고 INVALID_TYPE. */
function textOf(body: Record<string, unknown>, field: string, errors: FieldError[]): string | null {
  const value = body[field];
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  errors.push({ field, code: 'INVALID_TYPE' });
  return null;
}

// 검색어의 %·_·\는 글자로 찾는다.
function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => '\\' + c);
}

export function invalid(errors: readonly FieldError[]): ApiError<'VALIDATION_FAILED'> {
  return new ApiError(422, 'VALIDATION_FAILED', '입력값을 확인해 주세요.', { fields: errors });
}

function phoneInUse(details: { customerId?: string; active?: boolean }): ApiError<'PHONE_IN_USE'> {
  return new ApiError(409, 'PHONE_IN_USE', '이미 등록된 번호예요.', details);
}

/** 잠금을 우회한 쓰기(다른 경로)와 부딪혀 DB UNIQUE가 막은 경우 — 같은 409, 기존 고객은 알 수 없어 details 없음. */
function phoneRace(error: unknown): never {
  if ((error as { code?: string; constraint?: string }).code === '23505'
    && (error as { constraint?: string }).constraint === 'customer_shop_phone_key') throw phoneInUse({});
  throw error;
}

export function notFound(): ApiError<'NOT_FOUND'> {
  return new ApiError(404, 'NOT_FOUND', '고객을 찾을 수 없습니다.');
}
