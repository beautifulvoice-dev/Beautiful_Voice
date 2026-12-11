import type { ImportJob, ImportReport } from '@bv/contracts';
import { type CsvInvalid, type ExistingCustomers, planImport, similarKey } from '@bv/customers/import';
import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { ApiError } from '../common/api-error';
import { lockShopWrites } from '../common/shop-lock';
import { insertNote } from '../customers/customer-notes.service';
import { insertCustomer, invalid } from '../customers/customer.service';
import { WalletService } from '../wallet/wallet.service';

// S7 CSV 장부 가져오기(rev.3.1 §9, imports.openapi.yaml, 설계 2026-11-30 S7 §6). 해석·계획은 순수 엔진 @bv/customers/import.
// 미리 보기와 가져오기가 같은 planImport를 같은 매장 데이터로 불러 "미리 본 결과 = 가져온 결과"가 된다.
// 쓰기는 웹과 같은 도메인 함수만 쓴다: 고객 insertCustomer · 기록 insertNote · 선불 recordOpeningBalance · 횟수권 importPass(절대 규칙 4).

/** ASSUMPTION(설계 D6): CSV 글자는 UTF-8 1MB까지. 넘으면 413. JSON 본문 한도는 import-body-limit.ts(2MB). */
export const MAX_CONTENT_BYTES = 1_048_576;

interface ImportFile {
  fileName: string;
  content: string;
}

export interface ImportOutcome {
  created: boolean;
  job: ImportJob;
}

@Injectable()
export class CustomerImportService {
  constructor(private readonly wallet: WalletService) {}

  /** 저장하지 않는다. 같은 매장 데이터로 계획만 세워 리포트(이름 포함)를 돌려준다. */
  async preview(client: PoolClient, shopId: string, input: unknown): Promise<ImportReport> {
    const { content } = parseFile(input);
    return planned(content, await loadExisting(client, shopId)).report;
  }

  /**
   * 매장 쓰기 잠금 → 같은 파일(SHA-256)이 있으면 그때 결과(이름 없음) → 없으면 계획대로 쓰고 기록을 남긴다.
   * 한 트랜잭션이라 중간에 실패하면 아무것도 남지 않는다. 오류 행은 빼고 나머지를 넣는다(설계 D8).
   */
  async run(client: PoolClient, shopId: string, userId: string, input: unknown): Promise<ImportOutcome> {
    const { fileName, content } = parseFile(input);
    const sha = fileFingerprint(content);
    await lockShopWrites(client, shopId);

    const { rows: [done] } = await client.query<{ id: string; file_name: string; report: ImportReport; created_at: Date }>(
      "SELECT id, file_name, result AS report, created_at FROM crm.batch_job WHERE shop_id = $1 AND kind = 'customer_import' AND dedupe_key = $2",
      [shopId, sha]);
    if (done) {
      return { created: false, job: { ...done.report, id: done.id, fileName: done.file_name, createdAt: done.created_at.toISOString(), alreadyImported: true } };
    }

    const plan = planned(content, await loadExisting(client, shopId));
    // 출처는 상수 csv(M12-R8, 설계 22 D8). ASSUMPTION: 옛 값 csv_import → csv.
    for (const customer of plan.customers) {
      const { id } = await insertCustomer(client, shopId, customer.values, 'csv');
      for (const note of customer.notes) await insertNote(client, shopId, id, note, 'csv');
      if (customer.prepaidBalance) {
        await this.wallet.recordOpeningBalance(client, shopId, { customerId: id, item: { unitType: 'amount' }, value: customer.prepaidBalance });
      }
      for (const pass of customer.passes) {
        await this.wallet.importPass(client, shopId, { customerId: id, name: pass.name, menuId: null, remaining: pass.remaining });
      }
    }
    const { rows: [job] } = await client.query<{ id: string; created_at: Date }>(
      `INSERT INTO crm.batch_job (shop_id, kind, dedupe_key, file_name, totals, result, created_by, status)
       VALUES ($1, 'customer_import', $2, $3, $4, $5, $6, 'done') RETURNING id, created_at`,
      [shopId, sha, fileName, JSON.stringify(plan.storedReport.totals), JSON.stringify(plan.storedReport), userId]);
    return { created: true, job: { ...plan.report, id: job!.id, fileName, createdAt: job!.created_at.toISOString(), alreadyImported: false } };
  }
}

/**
 * 같은 파일 판단용 지문(SHA-256). BOM·줄바꿈(CRLF·CR → LF)·끝의 빈 줄만 맞춘 뒤 계산한다 — 같은 장부를 엑셀에서 다시 저장해
 * 줄바꿈만 바뀌어도 "이미 가져온 파일"로 잡아, 번호 없는 고객이 두 번 생기지 않게(#148 리뷰). 글자 내용은 바꾸지 않는다.
 */
export function fileFingerprint(content: string): string {
  const normalized = content.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n').replace(/\n+$/u, '');
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function planned(content: string, existing: ExistingCustomers) {
  const result = planImport(content, existing);
  if (!result.ok) throw csvInvalid(result.error);
  return result.plan;
}

/** 엣지 ③-2·④: 매장의 번호(숨김 포함)와 이름 + 선불 잔액. 매장 잠금 안(가져오기) 또는 같은 트랜잭션(미리 보기)에서 읽는다. */
async function loadExisting(client: PoolClient, shopId: string): Promise<ExistingCustomers> {
  const { rows } = await client.query<{ name: string; phone: string | null; balance: string }>(
    `SELECT c.name, c.phone, coalesce(sum(w.signed_delta), 0)::bigint AS balance
       FROM crm.customer c
       LEFT JOIN crm.wallet_entry w
         ON w.shop_id = c.shop_id AND w.customer_id = c.id AND w.unit_type = 'amount' AND w.deleted_at IS NULL
      WHERE c.shop_id = $1
      GROUP BY c.id, c.name, c.phone`, [shopId]);
  return {
    phones: new Set(rows.flatMap((r) => (r.phone ? [r.phone] : []))),
    similar: new Set(rows.map((r) => similarKey(r.name, Number(r.balance)))),
  };
}

/** 요청 형식(422 VALIDATION_FAILED) → 글자 크기(413). 칸은 fileName·content 두 개만. */
function parseFile(input: unknown): ImportFile {
  const body = typeof input === 'object' && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const fields: { field: string; code: string }[] = [];
  for (const key of Object.keys(body)) if (key !== 'fileName' && key !== 'content') fields.push({ field: key, code: 'NOT_ALLOWED' });
  const fileName = typeof body.fileName === 'string' ? body.fileName.trim() : '';
  if (fileName === '' || fileName.length > 200) fields.push({ field: 'fileName', code: 'REQUIRED' });
  if (typeof body.content !== 'string' || body.content === '') fields.push({ field: 'content', code: 'REQUIRED' });
  if (fields.length > 0) throw invalid(fields);
  const content = body.content as string;
  if (Buffer.byteLength(content, 'utf8') > MAX_CONTENT_BYTES) {
    throw new ApiError(413, 'PAYLOAD_TOO_LARGE', '파일이 너무 커요.', { maxBytes: MAX_CONTENT_BYTES });
  }
  return { fileName, content };
}

function csvInvalid(error: CsvInvalid): ApiError<'CSV_INVALID'> {
  return new ApiError(422, 'CSV_INVALID', 'CSV 파일을 읽을 수 없어요.', { ...error });
}
