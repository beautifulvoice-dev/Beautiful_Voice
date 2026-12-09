import type { ContactImportResponse, PhoneContact } from '@bv/contracts';
import { planContactImport } from '@bv/customers/contact-import';
import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { lockShopWrites } from '../common/shop-lock';
import { insertCustomer, invalid } from '../customers/customer.service';

// A2 폰 연락처 가져오기(contact-imports.openapi.yaml, 정본 M01 1-1·D-78). 원장이 앱에서 고른 연락처만 받는다.
// 계획은 순수 함수 @bv/customers/contact-import, 쓰기는 웹과 같은 insertCustomer(출처 onboarding, ST-M1-23)만 쓴다(절대 규칙 4).

/** CSV 가져오기(MAX_IMPORT_ROWS)와 같은 한도. */
export const MAX_CONTACTS = 2000;
const NAME_MAX = 200;
const PHONE_MAX = 40;

@Injectable()
export class ContactImportService {
  /**
   * 매장 쓰기 잠금 → 매장 번호(활성·숨김)를 읽고 계획 → 만들 고객만 넣는다. 한 트랜잭션이라 중간에 실패하면 아무것도 남지 않는다.
   * 잠금 안에서 번호를 읽어, 동시에 온 다른 가져오기·손 입력과 같은 번호 고객이 둘 생기지 않는다.
   */
  async run(client: PoolClient, shopId: string, input: unknown): Promise<ContactImportResponse> {
    const contacts = parseRequest(input);
    await lockShopWrites(client, shopId);
    const { rows } = await client.query<{ phone: string }>(
      'SELECT phone FROM crm.customer WHERE shop_id = $1 AND phone IS NOT NULL', [shopId]);
    const plan = planContactImport(contacts, new Set(rows.map((r) => r.phone)));
    for (const { values } of plan.customers) await insertCustomer(client, shopId, values, 'onboarding');
    return { success: true, data: { contactImport: plan.result }, error: null };
  }
}

/** 요청 모양 검사(422 VALIDATION_FAILED). 빈 이름·잘못된 번호는 요청 오류가 아니라 그 줄의 결과다. */
function parseRequest(input: unknown): PhoneContact[] {
  const fields: { field: string; code: string }[] = [];
  const body = isObject(input) ? input : {};
  for (const key of Object.keys(body)) if (key !== 'contacts') fields.push({ field: key, code: 'NOT_ALLOWED' });
  const contacts = body.contacts;
  if (!Array.isArray(contacts) || contacts.length === 0) {
    fields.push({ field: 'contacts', code: 'REQUIRED' });
    throw invalid(fields);
  }
  if (contacts.length > MAX_CONTACTS) {
    fields.push({ field: 'contacts', code: 'TOO_MANY' });
    throw invalid(fields);
  }
  contacts.forEach((contact: unknown, index) => {
    const at = `contacts[${index}]`;
    if (!isObject(contact)) {
      fields.push({ field: at, code: 'INVALID' });
      return;
    }
    for (const key of Object.keys(contact)) if (key !== 'name' && key !== 'phone') fields.push({ field: `${at}.${key}`, code: 'NOT_ALLOWED' });
    if (typeof contact.name !== 'string' || contact.name.length > NAME_MAX) fields.push({ field: `${at}.name`, code: 'INVALID' });
    const { phone } = contact;
    if (!('phone' in contact) || !(phone === null || (typeof phone === 'string' && phone.length <= PHONE_MAX))) {
      fields.push({ field: `${at}.phone`, code: 'INVALID' });
    }
  });
  if (fields.length > 0) throw invalid(fields);
  return contacts as PhoneContact[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
