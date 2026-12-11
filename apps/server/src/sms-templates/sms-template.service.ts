import type { SmsTemplate, SmsTemplateInvalidReason, SmsTemplateKey } from '@bv/contracts';
import { validateSmsTemplate } from '@bv/sms';
import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ApiError } from '../common/api-error';
import { lockShopWrites } from '../common/shop-lock';
import { invalid, UUID } from '../customers/customer.service';
import { recoverPreVisitReminders } from '../sms/pre-visit-sync';

// 문자 양식(BEA-169, sms.openapi.yaml, 설계 2026-11-30 F5 서버). 기본 4종만 다룬다 — 만들기·지우기는 없다(앱 권한 UPDATE body만).
// 본문 검사는 화면과 같은 @bv/sms validateSmsTemplate. 서버 검사가 최종이다(§7.2).

/** 명세 §7.1 순서. 화면 목록도 이 순서로 보인다. */
export const TEMPLATE_KEYS: readonly SmsTemplateKey[] = ['pre_visit', 'post_session', 'post_amount', 'post_general'];
const SMS_MAX_BYTES = 90;

// 양식은 매장 칸(crm.shop.sms_templates, 054)의 키별 값이다. 화면 API 모양(id·version)은 그대로 둔다.
const ENTRIES = `SELECT (t.value->>'id')::uuid AS id, t.key, t.value->>'body' AS body, (t.value->>'version')::integer AS version,
    (t.value->>'updated_at')::timestamptz AS "updatedAt"`;
interface TemplateRow {
  id: string;
  key: SmsTemplateKey;
  body: string;
  version: number;
  updatedAt: Date;
}

@Injectable()
export class SmsTemplateService {
  async list(client: PoolClient, shopId: string): Promise<SmsTemplate[]> {
    const { rows } = await client.query<TemplateRow>(
      `${ENTRIES} FROM crm.shop s, jsonb_each(s.sms_templates) t
        WHERE s.id = $1 AND t.key = ANY($2::text[])
        ORDER BY array_position($2::text[], t.key)`,
      [shopId, TEMPLATE_KEYS],
    );
    return rows.map(toTemplate);
  }

  /** 본문만 고친다. 순서: 없음(404) → 본문 규칙(422) → 읽은 version(409). */
  async update(client: PoolClient, shopId: string, templateId: string, input: unknown): Promise<SmsTemplate> {
    const { body, version } = parsePatch(input);
    if (!UUID.test(templateId)) throw templateNotFound();
    await lockShopWrites(client, shopId);
    const { rows: [row] } = await client.query<TemplateRow>(
      `${ENTRIES} FROM (SELECT sms_templates FROM crm.shop WHERE id = $1 FOR NO KEY UPDATE) s, jsonb_each(s.sms_templates) t
        WHERE t.value->>'id' = $2 AND t.key = ANY($3::text[])`,
      [shopId, templateId, TEMPLATE_KEYS],
    );
    if (!row) throw templateNotFound();

    const checked = validateSmsTemplate(row.key, body);
    if (!checked.ok) {
      // field(body/title)는 양식에선 늘 body라 빼고, 나머지는 @bv/sms 오류 그대로 돌려준다.
      const { code, ...rest } = checked.error;
      // 저장 검사(validate)가 내는 코드는 계약의 SmsTemplateInvalidReason 6종뿐이다(렌더 전용 코드는 나오지 않음).
      const details: Record<string, unknown> = { reason: code as SmsTemplateInvalidReason };
      for (const [k, v] of Object.entries(rest)) if (k !== 'field') details[k] = v;
      throw new ApiError(422, 'TEMPLATE_INVALID', '보낼 수 없는 문구가 있어요.', details);
    }
    if (row.version !== version) {
      throw new ApiError(409, 'VERSION_CONFLICT', '다른 곳에서 먼저 고쳤어요. 새로 불러와 주세요.', { current: toTemplate(row) });
    }

    // 본문만 바꾼다. 판 +1과 시각은 트리거(guard_shop_sms_templates)가 올린다.
    const { rows: [saved] } = await client.query<TemplateRow>(
      `WITH updated AS (
         UPDATE crm.shop SET sms_templates = jsonb_set(sms_templates, ARRAY[$2::text, 'body'], to_jsonb($3::text))
          WHERE id = $1 AND (sms_templates->$2::text->>'version')::integer = $4
          RETURNING sms_templates)
       ${ENTRIES} FROM updated, jsonb_each(updated.sms_templates) t WHERE t.key = $2::text`,
      [shopId, row.key, body, version],
    );
    if (saved!.key === 'pre_visit') await recoverPreVisitReminders(client, shopId);
    return toTemplate(saved!);
  }
}

function parsePatch(input: unknown): { body: string; version: number } {
  const fields: { field: string; code: string }[] = [];
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw invalid([{ field: 'body', code: 'REQUIRED' }]);
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) if (key !== 'body' && key !== 'version') fields.push({ field: key, code: 'NOT_ALLOWED' });
  if (typeof record.body !== 'string') fields.push({ field: 'body', code: 'REQUIRED' });
  if (!Number.isSafeInteger(record.version) || (record.version as number) < 1) fields.push({ field: 'version', code: 'REQUIRED' });
  if (fields.length) throw invalid(fields);
  return { body: record.body as string, version: record.version as number };
}

function toTemplate(row: TemplateRow): SmsTemplate {
  const byteLength = bytesOf(row);
  return {
    id: row.id,
    key: row.key,
    body: row.body,
    byteLength,
    messageType: byteLength <= SMS_MAX_BYTES ? 'SMS' : 'LMS',
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** 저장된 본문은 검사를 거쳐 들어오므로 보통 validate가 길이를 준다. 다른 경로로 들어온 행이면 같은 셈법(1·2바이트)으로 어림한다. */
function bytesOf(row: TemplateRow): number {
  const checked = validateSmsTemplate(row.key, row.body);
  if (checked.ok) return checked.value.byteLength;
  let bytes = 0;
  for (const character of row.body) bytes += character.codePointAt(0)! <= 0x7f ? 1 : 2;
  return Math.min(Math.max(bytes, 1), 2000);
}

function templateNotFound(): ApiError<'TEMPLATE_NOT_FOUND'> {
  return new ApiError(404, 'TEMPLATE_NOT_FOUND', '문자 양식을 찾을 수 없어요.');
}
