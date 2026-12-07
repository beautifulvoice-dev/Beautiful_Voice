// 읽지 못한 연락 가짜 저장소(합성 데이터).
import { HttpError } from '@/lib/http';
import type { ContactsApi, UnreadContact, UnreadContactDetail } from './api';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export function seedUnreadContacts(now = Date.now()): UnreadContactDetail[] {
  const ago = (min: number) => new Date(now - min * 60_000).toISOString();
  const contact = (n: number, fields: Partial<UnreadContactDetail>): UnreadContactDetail => ({
    id: id(n), version: 1, channel: 'call', occurredAt: ago(n - 700), phone: null, customer: null,
    reason: 'judgment_failed', hasRecording: false, body: null, ...fields,
  });
  return [
    contact(720, { customer: { id: id(820), name: '고객D' }, phone: '01000000720', reason: 'no_recording' }),
    contact(735, { phone: '01000000735', hasRecording: true }),
    contact(790, { channel: 'sms', body: '내일 오후에 자리 있나요?' }),
    contact(800, { channel: 'sms', phone: '01000000800', body: '다음 주 화요일 3시 예약 부탁드려요' }),
  ];
}

export function createMockContacts(seed = seedUnreadContacts(), pageSize = 50): ContactsApi {
  const contacts = new Map(seed.map((c) => [c.id, c]));
  const take = (contactId: string, version: number) => {
    const found = contacts.get(contactId);
    if (!found) throw new HttpError(409, 'INVALID_TRANSITION');
    if (found.version !== version) throw new HttpError(409, 'VERSION_CONFLICT');
    contacts.delete(contactId);
  };
  return {
    async listUnread(cursor) {
      const all = [...contacts.values()].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
      const from = Number(cursor ?? 0);
      const items = all.slice(from, from + pageSize).map((c): UnreadContact => ({ id: c.id, version: c.version, channel: c.channel, occurredAt: c.occurredAt, phone: c.phone, customer: c.customer, reason: c.reason, hasRecording: c.hasRecording }));
      return { items, nextCursor: from + pageSize < all.length ? String(from + pageSize) : null, total: all.length };
    },
    async get(contactId) {
      const found = contacts.get(contactId);
      if (!found) throw new HttpError(404, 'NOT_FOUND');
      return found;
    },
    // shortcut: 가짜 녹음 파일은 없다 — 재생기만 보인다. 실제 재생은 S11-1 API 연결 때 확인한다.
    recordingUrl: (contactId) => `/api/contacts/${contactId}/recording`,
    async acknowledge(contactId, version) { take(contactId, version); },
  };
}
