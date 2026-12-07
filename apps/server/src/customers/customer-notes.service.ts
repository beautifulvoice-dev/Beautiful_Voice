import type { CustomerNote, Page } from '@bv/contracts';
import { validateNoteContent } from '@bv/customers/notes';
import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ApiError } from '../common/api-error';
import { decodeCursor, parseLimit, toPage } from '../common/pagination';
import type { SourceChannel } from '../common/source-channel';
import { invalid, notFound, UUID } from './customer.service';

// 고객 누적 기록(rev.3.1 §4.1, BEA-227 ③, 설계 D2). 쓰기만 — 고치기·지우기 API는 없고 DB 권한도 없다(016).
// 모든 쿼리는 withShop 트랜잭션 안 + shop_id 조건(절대 규칙 5). 기록 내용은 개인정보일 수 있어 오류·로그에 넣지 않는다(절대 규칙 8).
@Injectable()
export class CustomerNoteService {
  /** 최신순 + keyset 커서(쓴 시각 마이크로초, id). 지갑 거래 목록과 같은 커서 방식. */
  async list(
    client: PoolClient, shopId: string, customerId: string, query: { cursor?: string; limit?: string },
  ): Promise<Page<CustomerNote>> {
    const limit = parseLimit(query.limit);
    const cursor = decodeCursor(query.cursor);
    if (cursor && (typeof cursor.v !== 'string' || !CURSOR_AT.test(cursor.v) || !UUID.test(cursor.id))) {
      throw new ApiError(400, 'INVALID_CURSOR', 'cursor is invalid');
    }
    await requireCustomer(client, shopId, customerId);
    const { rows } = await client.query<NoteRow>(
      `SELECT ${NOTE_COLUMNS}, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"
         FROM crm.customer_notes
        WHERE shop_id = $1 AND customer_id = $2
          AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::uuid))
        ORDER BY created_at DESC, id DESC
        LIMIT $5`,
      [shopId, customerId, cursor?.v ?? null, cursor?.id ?? null, limit + 1]);
    const page = toPage(rows, limit, (n) => ({ v: n.cursorAt, id: n.id }));
    return { items: page.items.map(toNote), nextCursor: page.nextCursor };
  }

  /** 기록 한 줄 추가. 숨김 고객에게도 쓸 수 있다(숨김은 삭제가 아니다, 결정 R30). */
  async add(client: PoolClient, shopId: string, customerId: string, input: unknown, source: SourceChannel): Promise<CustomerNote> {
    const content = contentOf(input, 'content');
    await requireCustomer(client, shopId, customerId);
    return insertNote(client, shopId, customerId, content, source);
  }
}

/**
 * 같은 트랜잭션에서 기록을 넣는다 — 등록의 firstNote(설계 D8)도 이 함수를 쓴다.
 * ASSUMPTION: created_by(쓴 원장)는 아직 비워 둔다. 1계정 1매장이라 지금은 원장이 한 명이고, 가드가 user_id를 넘기게 되면 채운다.
 */
export async function insertNote(
  client: PoolClient, shopId: string, customerId: string, content: string, source: SourceChannel,
): Promise<CustomerNote> {
  const { rows: [row] } = await client.query<CustomerNote>(
    `INSERT INTO crm.customer_notes (shop_id, customer_id, content, created_source)
     VALUES ($1, $2, $3, $4) RETURNING ${NOTE_COLUMNS}`,
    [shopId, customerId, content, source]);
  return row!;
}

/** 요청 본문의 기록 칸을 검사해 정리된 내용을 돌려준다. 글이 아니면 INVALID_TYPE, 비었으면 CONTENT_REQUIRED(422). */
export function contentOf(input: unknown, field: 'content' | 'firstNote'): string {
  const body = typeof input === 'object' && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const value = body[field];
  if (typeof value !== 'string') throw invalid([{ field, code: value === undefined || value === null ? 'CONTENT_REQUIRED' : 'INVALID_TYPE' }]);
  const checked = validateNoteContent(value);
  if (!checked.ok) throw invalid([{ field, code: 'CONTENT_REQUIRED' }]);
  return checked.value;
}

async function requireCustomer(client: PoolClient, shopId: string, customerId: string): Promise<void> {
  if (!UUID.test(customerId)) throw notFound();
  const { rowCount } = await client.query('SELECT 1 FROM crm.customer WHERE shop_id = $1 AND id = $2', [shopId, customerId]);
  if (rowCount === 0) throw notFound();
}

const NOTE_COLUMNS = `id, customer_id AS "customerId", content, created_at AS "createdAt"`;
const CURSOR_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
type NoteRow = CustomerNote & { cursorAt: string };
const toNote = (row: NoteRow): CustomerNote => ({
  id: row.id, customerId: row.customerId, content: row.content, createdAt: row.createdAt,
});
