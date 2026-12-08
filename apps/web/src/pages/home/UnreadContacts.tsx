// 홈-A "읽지 못한 연락 N건" 띠와 /home/contacts 화면(정본 D-120, 설계 20 끝 장).
// 문자·통화를 한 목록에 보이고 번호(명단 손님은 이름)·시각·원문·녹음을 보인다. 원장은 [확인 완료]로 내린다.
import { ActionButton, Badge } from '@seed-design/react';
import { ChevronLeft } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { EmptyState, ErrorState } from '@/components/states/DataState';
import { reasonText, type ContactsApi, type UnreadContact } from '@/features/contacts/api';
import { REJECTED_TEXT } from '@/features/settings/problems';
import { useContactsApi } from '@/features/contacts/useContactsApi';
import { formatPhone } from '@/features/customers/model';
import { randomKey } from '@/features/settings/useSaveAction';
import { HttpError } from '@/lib/http';
import { useIsPhone } from '@/lib/useLayout';
import { useLoad } from '@/lib/useLoad';
import { when } from './BookingInspector';

const REFRESH_MS = 10_000;
const who = (c: Pick<UnreadContact, 'customer' | 'phone'>) => c.customer?.name ?? (c.phone ? formatPhone(c.phone) : '번호 비공개');

/** 홈과 같은 주기로 다시 읽는다 — 10초마다, 그리고 화면으로 돌아올 때. 앞 요청이 남아 있으면 건너뛴다. */
export function useAutoRefresh(reload: () => void, isLoading: () => boolean) {
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === 'visible' && !isLoading()) reload(); };
    const timer = setInterval(refresh, REFRESH_MS);
    window.addEventListener('focus', refresh);
    return () => { clearInterval(timer); window.removeEventListener('focus', refresh); };
  }, [reload, isLoading]);
}

/** 홈 맨 위 띠. 미연결·0건이면 없다. 실패하면 마지막 건수를 두고 [다시 시도](설계 20 권장5). */
export function UnreadContactsBanner({ api: supplied }: { api?: ContactsApi | null }) {
  const api = useContactsApi(supplied);
  return api ? <Banner api={api} /> : null;
}

function Banner({ api }: { api: ContactsApi }) {
  const { state, reload, isLoading } = useLoad(useCallback(() => api.listUnread(), [api]), true);
  useAutoRefresh(reload, isLoading);
  const retry = <ActionButton variant="ghost" size="small" onClick={reload}>다시 시도</ActionButton>;
  if (state.status === 'loading') return null;
  if (state.status === 'error') {
    return <p role="status" className="mb-3 flex items-center justify-between gap-2 rounded-xl border border-line px-4 py-2 text-sm">읽지 못한 연락을 불러오지 못했어요. {retry}</p>;
  }
  const { total } = state.data;
  if (total === 0 && !state.refreshFailed) return null;
  return (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-neutral-weak px-4 py-2 text-sm">
      <Link to="/home/contacts" className="min-h-11 content-center font-semibold">
        읽지 못한 연락 <span className="tabular-nums text-brand-text">{total}건</span> · 보기
      </Link>
      {state.refreshFailed && <span role="status" className="flex items-center gap-1 text-ink-soft">최신 건수를 불러오지 못했어요. {retry}</span>}
    </div>
  );
}

/** login: 로그인이 끝났다(401) — 다시 로그인하러 가는 링크를 함께 보인다. */
type Notice = { text: string; alert?: boolean; login?: true };

export function UnreadContactsPage({ api: supplied }: { api?: ContactsApi | null }) {
  const api = useContactsApi(supplied);
  if (!api) return <EmptyState title="아직 준비 중인 화면이에요" />;
  return <ContactsScreen api={api} />;
}

function ContactsScreen({ api }: { api: ContactsApi }) {
  const phoneLayout = useIsPhone();
  const pages = useRef(1);
  const load = useCallback(async () => {
    let page = await api.listUnread();
    for (let i = 1; i < pages.current && page.nextCursor; i += 1) {
      const next = await api.listUnread(page.nextCursor);
      page = { items: [...page.items, ...next.items], nextCursor: next.nextCursor, total: next.total };
    }
    return page;
  }, [api]);
  const { state, reload, isLoading } = useLoad(load, true);
  useAutoRefresh(reload, isLoading);
  const [selected, select] = useState<string>();
  const [notice, notify] = useState<Notice>();
  const items = state.status === 'ok' ? state.data.items : [];
  const contact = items.find(({ id }) => id === selected);
  const done = (next: Notice) => { notify(next); select(undefined); reload(); };
  const showDetail = phoneLayout && contact;

  return (
    <div className="px-4 py-6 md:px-6">
      <Link to="/home" className="mb-3 flex min-h-11 items-center gap-1 text-sm font-semibold text-brand-text"><ChevronLeft aria-hidden size={18} /> 홈으로</Link>
      {/* 목록 밖에 둔다: 휴대폰 폭에서 상세를 열면 목록이 숨으므로 실패 안내도 같이 숨었다. */}
      {notice && (
        <p role={notice.alert ? 'alert' : 'status'} className="mb-3 rounded-xl border border-line px-4 py-3 text-sm">
          {notice.text}
          {notice.login && <Link to="/login" className="ml-2 font-semibold text-brand-text underline">다시 로그인</Link>}
        </p>
      )}
      <div className="grid items-start overflow-hidden rounded-xl border border-line md:grid-cols-[7fr_5fr]">
        <section aria-labelledby="unread-heading" hidden={!!showDetail}>
          <h1 id="unread-heading" className="border-b border-line bg-neutral-weak px-4 py-3 text-base font-bold">
            읽지 못한 연락 <span className="ml-2 tabular-nums text-brand-text">{state.status === 'ok' ? state.data.total : 0}</span>
          </h1>
          {state.status === 'loading' && <p role="status" className="p-4 text-sm">불러오는 중이에요.</p>}
          {state.status === 'error' && <ErrorState onRetry={reload} />}
          {state.status === 'ok' && state.refreshFailed && (
            <p role="status" className="flex items-center justify-between border-b border-line px-4 py-2 text-sm">최신 목록을 불러오지 못했어요.
              <ActionButton variant="ghost" size="small" onClick={reload}>다시 시도</ActionButton></p>
          )}
          {state.status === 'ok' && (items.length === 0 ? <EmptyState title="읽지 못한 연락이 없어요" /> : (
            <ul className="divide-y divide-line">
              {items.map((item) => (
                <li key={item.id}>
                  <button type="button" aria-expanded={item.id === selected} onClick={() => { select(item.id); notify(undefined); }}
                    className={`block min-h-16 w-full px-4 py-3 text-left ${item.id === selected ? 'bg-brand-weak ring-1 ring-inset ring-brand-line' : 'hover:bg-neutral-weak'}`}>
                    <span className="flex flex-wrap items-center gap-x-2 text-sm">
                      <Badge.Root tone="neutral" variant="weak" size="medium"><Badge.Label>{item.channel === 'call' ? '통화' : '문자'}</Badge.Label></Badge.Root>
                      <strong className="text-base">{who(item)}</strong>
                      <time dateTime={item.occurredAt} className="tabular-nums text-ink-soft">{when.format(new Date(item.occurredAt))}</time>
                    </span>
                    <span className="mt-1 block text-sm text-ink-soft">{reasonText[item.reason]}{item.hasRecording && ' · 녹음 있음'}</span>
                  </button>
                </li>
              ))}
            </ul>
          ))}
          {state.status === 'ok' && state.data.nextCursor && (
            <div className="border-t border-line p-3">
              <ActionButton variant="neutralWeak" size="medium" className="w-full" onClick={() => { pages.current += 1; reload(); }}>더 보기</ActionButton>
            </div>
          )}
        </section>
        {showDetail && (
          <button type="button" className="flex min-h-11 items-center gap-1 border-b border-line px-4 text-sm font-semibold text-brand-text" onClick={() => select(undefined)}>
            <ChevronLeft aria-hidden size={18} /> 목록으로
          </button>
        )}
        {contact && <ContactDetail key={`${contact.id}:${contact.version}`} api={api} contact={contact} done={done} notify={notify} />}
      </div>
    </div>
  );
}

function ContactDetail({ api, contact, done, notify }: {
  api: ContactsApi; contact: UnreadContact; done: (notice: Notice) => void; notify: (notice: Notice) => void;
}) {
  const { state } = useLoad(useCallback(() => api.get(contact.id), [api, contact.id]));
  const [busy, setBusy] = useState(false);
  // 같은 연락·버전이면 같은 키 — 결과를 못 받고 다시 눌러도 한 번만 처리된다. 서버가 거절(4xx)하면 다음은 새 키.
  const key = useRef(randomKey());

  async function acknowledge() {
    setBusy(true);
    try {
      await api.acknowledge(contact.id, contact.version, key.current);
      done({ text: '확인 완료로 내렸어요.' });
    } catch (error) {
      if (!(error instanceof HttpError) || error.status >= 500) {
        notify({ alert: true, text: '결과를 확인하지 못했어요. 다시 눌러 주세요.' });
        return;
      }
      key.current = randomKey();
      // 늦게 온 녹음으로 자동 판정돼 빠졌거나(409 INVALID_TRANSITION) 버전이 바뀌었거나 없어졌다(404).
      if (error.status === 409 || error.status === 404) done({ alert: true, text: '그사이 바뀌었어요. 목록을 다시 불러왔어요.' });
      // 로그인 만료는 다른 화면처럼 다시 로그인하게 한다(캘린더·CSV와 같은 문구).
      else if (error.status === 401) notify({ alert: true, text: '로그인이 끝났어요. 다시 로그인해 주세요.', login: true });
      else notify({ alert: true, text: REJECTED_TEXT });
    } finally { setBusy(false); }
  }

  const detail = state.status === 'ok' ? state.data : undefined;
  return (
    <aside aria-label="연락 상세" className="min-w-0 border-t border-line md:border-t-0 md:border-l">
      <h2 className="border-b border-line bg-neutral-weak px-4 py-3 text-base font-bold">상세</h2>
      <div className="space-y-4 p-4">
        <p className="text-sm">{contact.channel === 'call' ? '통화' : '문자'} · <strong>{who(contact)}</strong>
          {contact.customer && contact.phone && ` · ${formatPhone(contact.phone)}`} · {when.format(new Date(contact.occurredAt))}</p>
        <p className="text-sm text-ink-soft">{reasonText[contact.reason]}</p>
        {state.status === 'error' && <p role="status" className="text-sm text-ink-soft">원문을 불러오지 못했어요.</p>}
        {detail?.body && <p aria-label="원문" className="whitespace-pre-wrap rounded-lg border border-line bg-neutral-weak px-3 py-2 text-sm">{detail.body}</p>}
        {contact.hasRecording && <audio controls preload="none" src={api.recordingUrl(contact.id)} aria-label="녹음 다시 듣기" className="w-full" />}
        {/* 본 뒤 누르는 버튼이라 확인 창은 두지 않는다(D-120). */}
        <ActionButton variant="brandSolid" size="large" className="w-full" loading={busy} onClick={() => void acknowledge()}>확인 완료</ActionButton>
      </div>
    </aside>
  );
}
