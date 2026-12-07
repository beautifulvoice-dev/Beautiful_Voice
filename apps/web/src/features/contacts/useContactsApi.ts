// 읽지 못한 연락 창구 고르기: 주입(테스트) → 가짜 모드면 메모리 → 실제 모드는 null(설계 20 D13: 서버 API 전에는 띠를 숨긴다).
import { FAKE_API } from '@/lib/apiMode';
import type { ContactsApi } from './api';
import { createMockContacts } from './mockApi';

let fake: ContactsApi | null = null;

export function useContactsApi(injected?: ContactsApi | null): ContactsApi | null {
  if (injected !== undefined) return injected;
  // shortcut: 실제 연결은 연락 API 계약(설계 20 Q6) 뒤에 붙인다.
  return FAKE_API ? (fake ??= createMockContacts()) : null;
}
