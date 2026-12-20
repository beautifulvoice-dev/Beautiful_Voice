// 고객 상세 (W6, BEA-172·174). 디자인(11/20 인계 w5.png "W6 고객 상세"):
// 머리(큰 이름 · 전화) · 버튼 · 폰은 탭 [지갑·기록(처음) · 예약 · 정보 · 문자] — 기록 사항은 지갑 바로 아래(정본 M6-R12).
// 웹(≥768)은 디자인 D-1(설계 2026-11-29 ⑧): 목록과 같은 흰 시트 안에서 카드 없이 1px 선으로 한 줄 — 지갑 → 기록 사항 → 예약 → 보조 정보(펼치기).
// 웹에는 "문자 준비 중" 칸을 두지 않는다(머리의 문자 버튼이 자리).
// 예약 칸(ST-M6-21·22): "다가오는 예약"(시작 전 예정) 카드와 "지난 방문"(시각 옆 완료·취소·노쇼·예정 글자, 노쇼 행은 연한 빨강 — 디자인 D-2).
// 두 목록은 고객과 따로, 서로도 따로 읽는다(GET …/appointments?when) — 한쪽이 실패해도 다른 칸은 보이고 그 칸만 다시 불러온다.
// 지난 방문에는 그 예약에서 빠진 차감을 함께 적는다(M6-R13). 24시간 되돌리기로 차감취소된 차감은 "차감취소"로 따로 적는다(방문 기록은 남는다, M6-R30).
// 되돌린(voided) 예약은 오지 않는다(명세 1 §3.3).
// 같은 화면의 지갑에서 쓰기(차감취소·거래 고치기·지움 등)가 성공하면 지난 방문을 다시 읽는다 — 차감 줄이 지갑과 어긋나지 않게(#280 리뷰).
// 지갑 칸은 WalletPanel(S4 지갑 API, rev.3.1 §4.3 D-4). 문자 칸은 아직 "준비 중" 자리만 있다(설계서 W6, 2A-2-B3).
// 버튼(설계서 W6): 주 `예약 넣기`(캘린더의 예약 넣기 W3를 이 고객으로 채워 연다), `정보 고치기`, `문자 보내기`(M3라 꺼짐), ⋯(숨기기·되살리기).
// 숨김(BEA-173, 정본 M6-R9·ST-M6-17·18): 배지 "숨김". 숨길 때 확인 창 — 예정 예약이 있으면 "예정 예약 N건이 남아 있습니다",
// 예약·지갑 기록은 그대로, 예약은 취소되지 않는다. 숨긴 고객은 새 예약에 고를 수 없어 `예약 넣기`를 끈다(04 D3). API 칸은 그대로 active.
// 날짜는 캘린더와 같은 `11/24(화) 16:00`(shortDate·shopTime).
// ASSUMPTION: "고객 된 날"은 계약 Customer에 필드가 없어 넣지 않는다.
// rev.3.1(BEA-227 ⑥, 설계 2026-11-29 G4~G7·F2): 특이사항 한 칸 → "기록 사항"(쌓기, 최신순, + 추가),
// 문자 수신 거부 스위치(켤 때만 확인 — 예약된 안내 문자가 취소된다), 배지 "수신 거부 고객"(warning)·"문자 수신 불가 번호"(neutral, 유선).
import { ActionButton, AlertDialog, Badge, Callout, Icon, Popover, Switch, Tabs, useBreakpointValue } from '@seed-design/react';
import { ChevronDown, Ellipsis, MessageSquare } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { HttpError, NetworkError } from '@/lib/http';
import { useRetryKey } from '@/lib/retryKey';
import { shortDate } from '@/features/calendar/bookingText';
import { shopDate, shopTime } from '@/features/calendar/model';
import { EmptyState, ErrorState, LoadingState, StaleNote } from '@/components/states/DataState';
import { CustomerConflictError, NoteContentError, useCustomerApi, type VisitPage } from '@/features/customers/api';
import {
  formatBirthdate, formatNoteTime, formatPhone, VISIT_STATUS_TEXT, type CustomerDetail, type CustomerNote, type Visit, type VisitDeduction,
  type VisitScope,
} from '@/features/customers/model';
import { useWalletApi, WalletApiProvider, type WalletApi } from '@/features/wallet/api';
import { formatValue } from '@/features/wallet/model';
import { useLoad } from '@/lib/useLoad';
import { DetailSection } from './DetailSection';
import { WalletPanel } from './WalletPanel';
import { ConfirmTitle } from '@/components/ConfirmTitle';

type ShownStatus = keyof typeof VISIT_STATUS_TEXT;

export function CustomerDetailPage() {
  const { id = '' } = useParams();
  const api = useCustomerApi();
  const load = useCallback(() => api.get(id), [api, id]);
  const { state, reload } = useLoad(load, false, `customers:detail:${id}`);

  return (
    <div className="flex flex-col gap-4 px-4 pt-6 pb-8 md:gap-0 md:px-0 md:pt-0 md:pb-0">
      {/* 웹은 왼쪽에 목록이 있어 숨긴다(2단 배치). */}
      <Link to="/customers" className="text-sm text-ink-soft md:hidden">
        ‹ 고객 목록
      </Link>
      {state.status === 'loading' && <LoadingState />}
      {state.status === 'error' && <ErrorState onRetry={reload} />}
      {state.status === 'ok' && <StaleNote refreshing={state.refreshing} failed={state.refreshFailed} onRetry={reload} />}
      {state.status === 'ok' && !state.data && <EmptyState title="없는 고객이에요" />}
      {/* 고객이 바뀌면 상세를 새로 만든다 — 기억한 고객으로 바로 바뀔 때 앞 고객의 기록 초안·지갑 입력이 남지 않게(#369 Codex P1). */}
      {state.status === 'ok' && state.data && <CustomerView key={id} customer={state.data} onChanged={reload} />}
    </div>
  );
}

type Upcoming = { status: 'loading' } | { status: 'failed' } | { status: 'ready'; count: number; more: boolean };

/** 숨기기 확인 창의 예정 예약 줄(정본 M6-R9 문구). 0건이면 줄이 없다. */
function UpcomingNotice({ upcoming }: { upcoming: Upcoming }) {
  if (upcoming.status === 'loading') return <p className="text-sm text-ink-soft">예정 예약을 확인하는 중…</p>;
  if (upcoming.status === 'failed') return <p className="text-sm text-ink-soft">예정 예약 수를 확인하지 못했어요.</p>;
  if (upcoming.count === 0) return null;
  return (
    <Callout.Root tone="warning" role="status">
      <Callout.Content>
        <Callout.Description>
          예정 예약 {upcoming.more ? `${upcoming.count}건 넘게` : `${upcoming.count}건이`} 남아 있습니다
        </Callout.Description>
      </Callout.Content>
    </Callout.Root>
  );
}

/** 예약 시각 — 캘린더와 같은 형식 "11/24(화) 16:00"(매장 시간대). */
const visitTime = (iso: string) => `${shortDate(shopDate(Date.parse(iso)))} ${shopTime(iso)}`;

function CustomerView({ customer: c, onChanged }: { customer: CustomerDetail; onChanged: () => void }) {
  // 웹(≥768, 2단 배치)은 시트 안 한 줄(D-1), 폰은 탭.
  const isWeb = useBreakpointValue({ base: false, md: true }) ?? false;
  const api = useCustomerApi();
  const navigate = useNavigate();
  const inactive = c.active === false;
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const changingActive = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // 숨기기 확인 창이 열리면 예정 예약 수를 읽는다(정본 M6-R9). 경고만이라 못 읽어도 숨기기는 막지 않는다.
  const [upcoming, setUpcoming] = useState<Upcoming>({ status: 'loading' });
  useEffect(() => {
    if (!confirming || inactive) return;
    let live = true;
    setUpcoming({ status: 'loading' });
    api.countUpcoming(c.id).then(
      (r) => live && setUpcoming({ status: 'ready', ...r }),
      () => live && setUpcoming({ status: 'failed' }),
    );
    return () => {
      live = false;
    };
  }, [confirming, inactive, api, c.id]);

  // 같은 바꾸기를 다시 보내면(응답 유실 뒤) 같은 Idempotency-Key — 서버가 첫 결과를 돌려준다(#81 리뷰, 설계 05 D5).
  const retryKey = useRetryKey();
  const setActive = async (active: boolean) => {
    if (changingActive.current) return;
    changingActive.current = true;
    setBusy(true);
    setError(null);
    try {
      const idempotencyKey = retryKey.keyFor(JSON.stringify([c.id, c.version ?? null, active]));
      await api.setActive(c.id, active, { version: c.version, idempotencyKey });
      retryKey.settle();
      setConfirming(false);
      onChanged();
    } catch (err) {
      // 연결이 끊기거나 5xx가 오면 서버에 반영됐을 수 있어 같은 키로 다시 보낸다.
      const resultUnknown = err instanceof NetworkError || (err instanceof HttpError && err.status >= 500);
      if (!resultUnknown) retryKey.settle();
      if (err instanceof CustomerConflictError) {
        // 그사이 다른 곳에서 고객을 바꿨다 — 최신 고객을 다시 읽어 상태를 보여 주고, 필요하면 다시 고르게 한다(#81 리뷰).
        setConfirming(false);
        setError('다른 곳에서 이 고객이 바뀌어 최신 상태를 다시 불러왔어요. 확인한 뒤 다시 해 주세요.');
        onChanged();
      } else {
        setError('바꾸지 못했어요. 잠시 뒤 다시 해 주세요.');
      }
    } finally {
      changingActive.current = false;
      setBusy(false);
    }
  };
  // 수신 거부(F2): 켤 때만 확인 창. 같은 바꾸기 재전송은 같은 키(설계 05 D5).
  const optOutKey = useRetryKey();
  const [confirmingOptOut, setConfirmingOptOut] = useState(false);
  const setSmsOptOut = async (on: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const idempotencyKey = optOutKey.keyFor(JSON.stringify([c.id, c.version ?? null, on]));
      await api.setSmsOptOut(c.id, on, { version: c.version, idempotencyKey });
      optOutKey.settle();
      setConfirmingOptOut(false);
      onChanged();
    } catch (err) {
      const resultUnknown = err instanceof NetworkError || (err instanceof HttpError && err.status >= 500);
      if (!resultUnknown) optOutKey.settle();
      setConfirmingOptOut(false);
      if (err instanceof CustomerConflictError) {
        setError('다른 곳에서 이 고객이 바뀌어 최신 상태를 다시 불러왔어요. 확인한 뒤 다시 해 주세요.');
        onChanged();
      } else {
        setError('수신 거부를 바꾸지 못했어요. 잠시 뒤 다시 해 주세요.');
      }
    } finally {
      setBusy(false);
    }
  };
  const copyPhone = async () => {
    if (!c.phone) return;
    try {
      await navigator.clipboard.writeText(formatPhone(c.phone));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // 복사를 못 하는 브라우저 — 번호는 화면에 그대로 보인다.
    }
  };
  // 예약 넣기: 캘린더로 가서 W3를 이 고객으로 채워 연다(CalendarPage가 기록 상태 entryFor를 읽는다).
  const book = () => navigate('/calendar', { state: { entryFor: { id: c.id, name: c.name, phone: c.phone ?? null } } });
  const info = <InfoSection customer={c} collapsible={isWeb} />;
  const notes = <NotesCard customerId={c.id} />;
  const [walletWrites, setWalletWrites] = useState(0);
  const countWalletWrite = useCallback(() => setWalletWrites((n) => n + 1), []);
  const walletApi = useWalletWritesCounted(countWalletWrite);
  const visits = <VisitsCard key={c.id} customerId={c.id} walletWrites={walletWrites} />;
  const wallet = (
    <WalletApiProvider value={walletApi}>
      <WalletPanel key={c.id} customerId={c.id} />
    </WalletApiProvider>
  );
  // 문자는 아직 자리만(설계서 W6 "준비 중", 2A-2-B3)
  const messages = <ComingCard title="문자" text="준비 중" />;

  return (
    <>
      <div className="flex flex-col gap-3 md:border-b md:border-line md:p-4 lg:flex-row lg:items-end lg:justify-between">
        <div className="flex flex-col gap-0.5 lg:flex-row lg:items-baseline lg:gap-3">
          <div className="flex items-center gap-2">
            <h1 className="text-lg font-bold whitespace-nowrap text-ink">{c.name}</h1>
            {inactive && (
              <Badge.Root tone="neutral" variant="weak" size="large">
                <Badge.Label>숨김</Badge.Label>
              </Badge.Root>
            )}
            {c.smsOptOut && (
              <Badge.Root tone="warning" variant="weak" size="large">
                <Badge.Label>수신 거부 고객</Badge.Label>
              </Badge.Root>
            )}
          </div>
          {c.phone ? (
            <button
              type="button"
              onClick={copyPhone}
              className="w-fit text-left text-sm text-ink-soft tabular-nums"
              aria-label={`전화번호 ${formatPhone(c.phone)} 복사`}
            >
              {formatPhone(c.phone)}
              {copied && <span className="pl-2 text-brand-text">복사했어요</span>}
            </button>
          ) : null}
          {c.phone && c.phoneKind === 'landline' && (
            <Badge.Root tone="neutral" variant="weak" size="medium" className="w-fit">
              <Badge.Label>문자 수신 불가 번호</Badge.Label>
            </Badge.Root>
          )}
          {c.phone ? null : (
            <p className="text-sm text-ink-soft">연락처 미등록</p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {/* 폰에서는 스위치가 한 줄을 따로 쓰고 오른쪽 끝에 둔다. 글씨와 스위치는 붙여서 짝이 보이게(해나 12/03). */}
          <div className="max-lg:flex max-lg:basis-full max-lg:justify-end">
          <Switch.Root
            checked={c.smsOptOut === true}
            disabled={busy}
            onCheckedChange={(on) => (on ? setConfirmingOptOut(true) : void setSmsOptOut(false))}
            className="mr-1 w-fit shrink-0 justify-start gap-3"
          >
            <Switch.HiddenInput aria-label="문자 수신 거부" />
            <Switch.Label>수신 거부</Switch.Label>
            <Switch.Control>
              <Switch.Thumb />
            </Switch.Control>
          </Switch.Root>
          </div>
          <ActionButton variant="brandSolid" size="medium" disabled={inactive} onClick={book} className="max-lg:flex-1">
            예약 넣기
          </ActionButton>
          <ActionButton asChild variant="neutralWeak" size="medium">
            <Link to={`/customers/${c.id}/edit`}>정보 고치기</Link>
          </ActionButton>
          {/* 문자 보내기는 M3(2D-2) — 자리만 */}
          <ActionButton variant="neutralWeak" size="medium" layout="iconOnly" aria-label="문자 보내기" disabled>
            <Icon svg={<MessageSquare />} />
          </ActionButton>
          <Popover.Root open={menuOpen} onOpenChange={setMenuOpen} placement="bottom-end">
            <Popover.Trigger asChild>
              <ActionButton variant="ghost" size="medium" layout="iconOnly" aria-label="더보기" disabled={busy}>
                <Icon svg={<Ellipsis />} />
              </ActionButton>
            </Popover.Trigger>
            <Popover.Positioner>
              <Popover.Content className="p-1">
                <ActionButton
                  variant="ghost"
                  size="medium"
                  className="w-full justify-start"
                  loading={busy}
                  onClick={() => {
                    setMenuOpen(false);
                    if (inactive) void setActive(true);
                    else setConfirming(true);
                  }}
                >
                  {inactive ? '되살리기' : '숨기기'}
                </ActionButton>
              </Popover.Content>
            </Popover.Positioner>
          </Popover.Root>
        </div>
        {inactive && <p className="text-sm text-ink-soft lg:hidden">숨긴 고객은 새 예약에 고를 수 없어요.</p>}
        {error && !confirming && (
          <p role="alert" className="text-sm text-critical-text">
            {error}
          </p>
        )}
      </div>

      <AlertDialog.Root open={confirming} onOpenChange={setConfirming}>
        <AlertDialog.Backdrop />
        <AlertDialog.Positioner>
          <AlertDialog.Content>
            <AlertDialog.Header>
              <ConfirmTitle disabled={busy}>{c.name} 님을 숨길까요?</ConfirmTitle>
              <UpcomingNotice upcoming={upcoming} />
              <AlertDialog.Description>숨겨도 예약과 지갑 기록은 그대로 남아요. 예약도 취소되지 않아요.</AlertDialog.Description>
              {error && (
                // 확인 창은 모달이라 창 안에 알린다(뒤 화면은 가려짐)
                <p role="alert" className="text-sm text-critical-text">
                  {error}
                </p>
              )}
            </AlertDialog.Header>
            <AlertDialog.Footer className="gap-[5px]">
              <AlertDialog.Action asChild>
                <ActionButton variant="neutralWeak" size="large" flexGrow={1}>
                  그만두기
                </ActionButton>
              </AlertDialog.Action>
              <ActionButton variant="neutralSolid" size="large" flexGrow={1} loading={busy} onClick={() => setActive(false)}>
                숨기기
              </ActionButton>
            </AlertDialog.Footer>
          </AlertDialog.Content>
        </AlertDialog.Positioner>
      </AlertDialog.Root>

      <AlertDialog.Root open={confirmingOptOut} onOpenChange={setConfirmingOptOut}>
        <AlertDialog.Backdrop />
        <AlertDialog.Positioner>
          <AlertDialog.Content>
            <AlertDialog.Header>
              <ConfirmTitle disabled={busy}>{c.name} 님의 문자 수신을 거부할까요?</ConfirmTitle>
              <AlertDialog.Description>
                켜면 이 고객에게 예약된 안내 문자가 취소돼요. 끌 때까지 문자를 보내지 않아요.
              </AlertDialog.Description>
            </AlertDialog.Header>
            <AlertDialog.Footer className="gap-[5px]">
              <AlertDialog.Action asChild>
                <ActionButton variant="neutralWeak" size="large" flexGrow={1}>
                  그만두기
                </ActionButton>
              </AlertDialog.Action>
              <ActionButton variant="neutralSolid" size="large" flexGrow={1} loading={busy} onClick={() => setSmsOptOut(true)}>
                수신 거부 켜기
              </ActionButton>
            </AlertDialog.Footer>
          </AlertDialog.Content>
        </AlertDialog.Positioner>
      </AlertDialog.Root>

      {isWeb ? (
        // 시안 03-customers-wallet 순서: 지갑 → 기록 사항 → 예약, 생년월일·거주지는 맨 아래 "보조 정보"(L4).
        <div>
          {wallet}
          {notes}
          {visits}
          {info}
        </div>
      ) : (
        // 정본 M6-R12·ST-M6-21: 고객을 열면 지갑과 바로 아래 기록 사항이 먼저 보인다(rev.3.1 앱 시안 "지갑 요약 + 기록 사항 강조").
        <Tabs.Root defaultValue="wallet">
          <Tabs.List>
            <Tabs.Trigger value="wallet">지갑·기록</Tabs.Trigger>
            <Tabs.Trigger value="visits">예약</Tabs.Trigger>
            <Tabs.Trigger value="info">정보</Tabs.Trigger>
            <Tabs.Trigger value="messages">문자</Tabs.Trigger>
            <Tabs.Indicator />
          </Tabs.List>
          <Tabs.Content value="wallet" className="pt-4">
            {wallet}
            {notes}
          </Tabs.Content>
          <Tabs.Content value="visits" className="pt-4">
            {visits}
          </Tabs.Content>
          <Tabs.Content value="info" className="pt-4">
            {info}
          </Tabs.Content>
          <Tabs.Content value="messages" className="pt-4">
            {messages}
          </Tabs.Content>
        </Tabs.Root>
      )}
    </>
  );
}

/** 전화·생년월일·거주지. 웹은 맨 아래 "보조 정보"로 접어 두고(L4), 폰은 정보 탭에 펼쳐 보인다. */
function InfoSection({ customer: c, collapsible }: { customer: CustomerDetail; collapsible: boolean }) {
  const fields = (
      <dl className="grid grid-cols-[5rem_1fr] gap-y-2 text-sm">
        <dt className="text-ink-soft">전화</dt>
        <dd className="text-ink">{c.phone ? formatPhone(c.phone) : '없음'}</dd>
        {/* 생년월일·거주지는 개인정보라 상세에서만 보인다(목록 카드에는 없음). */}
        <dt className="text-ink-soft">생년월일</dt>
        <dd className="text-ink">{c.birthdate ? formatBirthdate(c.birthdate) : '없음'}</dd>
        <dt className="text-ink-soft">거주지</dt>
        <dd className="text-ink">{c.neighborhood ?? '없음'}</dd>
      </dl>
  );
  if (!collapsible) return <DetailSection title="정보">{fields}</DetailSection>;
  return (
    <section aria-label="정보" className="border-t border-line">
      {/* flex가 기본 펼침 삼각형을 지우므로 오른쪽에 화살표를 둔다(카본 QA-12). 열리면 뒤집힌다. */}
      <details className="group">
        <summary className="flex min-h-11 cursor-pointer items-center justify-between bg-neutral-weak px-4 py-2 text-base font-semibold text-ink">
          보조 정보
          <ChevronDown aria-hidden className="size-4 text-ink-soft transition-transform group-open:rotate-180" />
        </summary>
        <div className="border-t border-line px-4 py-3">{fields}</div>
      </details>
    </section>
  );
}

/** 기록 한 건을 처음에 보여 줄 줄 수(정본 D-172). */
export const NOTE_FOLD_LINES = 5;

/**
 * 기록 한 건(정본 D-172): 처음엔 5줄만 보이고 [더 보기]로 펼친다.
 * 장부에서 옮긴 기록(D-170)은 방문 한 번이 한 줄이라 수십 줄이 될 수 있다 — 지갑 아래가 길게 밀리지 않게.
 * 적은 줄이 5줄을 넘거나, 줄은 적어도 화면에서 감겨 5줄을 넘으면(긴 한 문단) 접는다.
 */
function NoteText({ content }: { content: string }) {
  const [open, setOpen] = useState(false);
  const [wrapsOver, setWrapsOver] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const manyLines = content.split('\n').length > NOTE_FOLD_LINES;
  useEffect(() => {
    const el = ref.current;
    if (!el || open) return;
    const measure = () => setWrapsOver(el.scrollHeight > el.clientHeight + 1);
    measure();
    // 창 너비가 바뀌면 같은 글도 감기는 줄 수가 달라진다 — 그때 다시 잰다.
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [content, open]);
  const foldable = manyLines || wrapsOver;
  return (
    <>
      <span ref={ref} className={`text-[15px] font-semibold whitespace-pre-line text-ink ${open ? '' : 'line-clamp-5'}`}>
        {content}
      </span>
      {foldable && (
        <button type="button" aria-expanded={open} className="self-start text-sm font-semibold text-brand-text" onClick={() => setOpen((v) => !v)}>
          {open ? '접기' : '더 보기'}
        </button>
      )}
    </>
  );
}

/**
 * 기록 사항(rev.3.1 §4.1, 디자인 §3.5 D-4 "강조 기록 사항"): 덮어쓰지 않고 쌓는다, 최신순.
 * 내용은 15px로 강조, 아래 쓴 날짜·시각. 같은 내용 재전송은 같은 키(응답 유실 뒤 두 번 쌓이지 않게).
 */
function NotesCard({ customerId }: { customerId: string }) {
  const api = useCustomerApi();
  const [items, setItems] = useState<CustomerNote[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [writing, setWriting] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const retryKey = useRetryKey();

  const loadMore = useCallback(async (from: string | null) => {
    setLoadFailed(false);
    try {
      const page = await api.listNotes(customerId, from);
      setItems((prev) => (from ? [...(prev ?? []), ...page.items] : page.items));
      setCursor(page.nextCursor);
    } catch {
      setLoadFailed(true);
    }
  }, [api, customerId]);
  useEffect(() => {
    void loadMore(null);
  }, [loadMore]);

  const save = async () => {
    setFailed(null);
    if (draft.trim() === '') return setFailed('내용을 적어 주세요.');
    setSaving(true);
    try {
      const note = await api.addNote(customerId, draft, { idempotencyKey: retryKey.keyFor(JSON.stringify([customerId, draft])) });
      retryKey.settle();
      setItems((prev) => [note, ...(prev ?? []).filter((n) => n.id !== note.id)]);
      setDraft('');
      setWriting(false);
    } catch (err) {
      // 연결이 끊기거나 5xx(502·504 프록시 시간 초과 등)면 서버가 이미 저장했을 수 있다 — 같은 키로 다시 보내 두 번 쌓이지 않게(수신 거부와 같은 기준, #108 리뷰).
      const resultUnknown = err instanceof NetworkError || (err instanceof HttpError && err.status >= 500);
      if (!resultUnknown) retryKey.settle();
      setFailed(err instanceof NoteContentError ? '내용을 적어 주세요.' : resultUnknown
        ? '저장 결과를 확인하지 못했어요. 같은 내용으로 다시 시도해 주세요.' : '저장하지 못했어요. 다시 시도해 주세요.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <DetailSection
      title="기록 사항"
      emphasis
      // 시안 "기록 사항 3건": 읽은 만큼 센다 — 더 있으면 "N건+".
      count={items && items.length > 0 && `${items.length}건${cursor ? '+' : ''}`}
      action={!writing && (
        <button type="button" className="text-sm font-semibold text-brand-text" onClick={() => setWriting(true)}>
          + 기록 추가
        </button>
      )}
    >
      {writing && (
        <div className="mb-3 flex flex-col gap-2">
          <textarea
            aria-label="새 기록"
            placeholder="시술 특이사항·압 세기·주의사항"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={2}
            disabled={saving}
            className="w-full rounded-lg border border-control-line bg-surface px-3 py-2 text-base text-ink"
          />
          {failed && (
            <p role="alert" className="text-sm text-critical-text">
              {failed}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <ActionButton variant="ghost" size="small" disabled={saving} onClick={() => { setWriting(false); setDraft(''); setFailed(null); }}>
              취소
            </ActionButton>
            <ActionButton variant="brandSolid" size="small" loading={saving} onClick={save}>
              저장
            </ActionButton>
          </div>
        </div>
      )}
      {loadFailed ? (
        <p className="text-sm text-ink-soft">
          기록을 불러오지 못했어요.{' '}
          <button type="button" className="underline" onClick={() => loadMore(null)}>
            다시 불러오기
          </button>
        </p>
      ) : items === null ? (
        <LoadingState shape="line" />
      ) : items.length === 0 ? (
        <p className="text-sm text-ink-soft">아직 기록이 없어요</p>
      ) : (
        <ul className="flex flex-col divide-y divide-line">
          {items.map((n) => (
            <li key={n.id} className="flex flex-col gap-1 py-3 first:pt-0">
              <NoteText content={n.content} />
              <span className="text-sm text-ink-soft tabular-nums">{formatNoteTime(n.createdAt)}</span>
            </li>
          ))}
        </ul>
      )}
      {cursor && !loadFailed && (
        <button type="button" className="mt-2 text-sm text-ink-soft underline" onClick={() => loadMore(cursor)}>
          더 보기
        </button>
      )}
    </DetailSection>
  );
}

/**
 * 지갑 API를 그대로 쓰되 쓰기(결제·차감·발급·차감취소·고치기·지움)가 성공하면 onWrite를 부른다.
 * 지갑 화면(WalletPanel·WalletDialogs)은 고치지 않고 이 화면이 감싸서 넘긴다.
 */
function useWalletWritesCounted(onWrite: () => void): WalletApi {
  const base = useWalletApi();
  return useMemo(() => {
    const after = <T,>(done: Promise<T>) => done.then((r) => { onWrite(); return r; });
    return {
      ...base,
      record: (input, options) => after(base.record(input, options)),
      issuePass: (input, options) => after(base.issuePass(input, options)),
      cancelDeduct: (entry, options) => after(base.cancelDeduct(entry, options)),
      patchEntry: (customerId, entryId, patch, options) => after(base.patchEntry(customerId, entryId, patch, options)),
    };
  }, [base, onWrite]);
}

/** 한 목록(예정 또는 지난)의 읽기 상태. 첫 쪽 + [더 보기]로 이어 붙인다. */
interface VisitList {
  page: VisitPage | null;
  /** first = 첫 쪽(또는 다시 읽기) 실패 → retry, more = 더 보기 실패 → loadMore */
  failed: 'first' | 'more' | null;
  loadingMore: boolean;
  retry: () => void;
  loadMore: () => void;
}

/** refreshKey가 바뀌면 첫 쪽을 다시 읽는다. 읽는 동안 지금 목록은 그대로 둔다. */
function useVisits(customerId: string, scope: VisitScope, limit: number, refreshKey = 0): VisitList {
  const api = useCustomerApi();
  const [page, setPage] = useState<VisitPage | null>(null);
  const [failed, setFailed] = useState<VisitList['failed']>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // 다시 읽으면 늦게 온 앞 응답을 버린다(고객이 바뀌면 VisitsCard가 key로 새로 생긴다).
  const current = useRef(0);
  useEffect(() => {
    const call = ++current.current;
    setFailed(null);
    setLoadingMore(false);
    api.listVisits(customerId, scope, { limit }).then(
      (p) => { if (call === current.current) setPage(p); },
      () => { if (call === current.current) setFailed('first'); },
    );
  }, [api, customerId, scope, limit, attempt, refreshKey]);
  const loadMore = async () => {
    if (!page?.nextCursor || loadingMore) return;
    const call = current.current;
    setLoadingMore(true);
    setFailed(null);
    try {
      const next = await api.listVisits(customerId, scope, { limit, cursor: page.nextCursor });
      if (call === current.current) setPage({ items: [...page.items, ...next.items], nextCursor: next.nextCursor });
    } catch {
      if (call === current.current) setFailed('more');
    } finally {
      if (call === current.current) setLoadingMore(false);
    }
  };
  return { page, failed, loadingMore, retry: () => setAttempt((n) => n + 1), loadMore };
}

function VisitsCard({ customerId, walletWrites }: { customerId: string; walletWrites: number }) {
  // 예정은 한 번에 넉넉히(1인 매장 한 고객의 앞으로 예약은 많지 않다), 지난 방문은 20건씩 더 보기.
  const upcoming = useVisits(customerId, 'upcoming', 100);
  // 지갑 쓰기가 성공하면 지난 방문(차감 줄)만 다시 읽는다. 다가오는 예약에는 차감이 없다.
  const past = useVisits(customerId, 'past', 20, walletWrites);
  const count = (l: VisitList) => (l.page ? `${l.page.items.length}${l.page.nextCursor ? '+' : ''}` : '–');
  const bothEmpty = upcoming.page?.items.length === 0 && past.page?.items.length === 0;
  return (
    <DetailSection title="예약" aside={`다가오는 ${count(upcoming)} · 지난 ${count(past)}`}>
      {bothEmpty ? (
        <p className="text-sm text-ink-soft">예약·방문 이력이 없어요</p>
      ) : (
        <div className="flex flex-col gap-4">
          <VisitListView list={upcoming} what="다가오는 예약" render={(items) => (
            <ul aria-label="다가오는 예약" className="flex flex-col gap-2">
              {items.map((v) => (
                <li key={v.id} className="rounded-lg border border-line p-3">
                  <VisitText visit={v} />
                </li>
              ))}
            </ul>
          )} />
          <div className="flex flex-col gap-1">
            <h3 className="text-sm font-semibold text-ink-soft">지난 방문</h3>
            <VisitListView list={past} what="지난 방문" render={(items) => (
              <ul aria-label="지난 방문" className="flex flex-col divide-y divide-line">
                {items.map((v) => (
                  // 디자인 D-2(카본 확정): 오른쪽 상태 배지 없이 시각 옆 글자로, 노쇼만 행 전체를 연한 빨강 표면으로. 취소는 흐린 글자.
                  <li key={v.id} data-status={v.status} className={`py-2 ${v.status === 'no_show' ? 'rounded-md bg-cal-noshow px-2' : ''}`}>
                    <VisitText visit={v} showStatus />
                  </li>
                ))}
              </ul>
            )} />
          </div>
        </div>
      )}
    </DetailSection>
  );
}

/** 한 목록: 불러오는 중 · 실패(다시 불러오기) · 비었음 · 항목 + [더 보기]. 읽지 못한 목록을 "없어요"로 보이지 않는다. */
function VisitListView({ list, what, render }: { list: VisitList; what: string; render: (items: Visit[]) => ReactNode }) {
  const { page, failed } = list;
  return (
    <div className="flex flex-col gap-2">
      {page === null && failed === null && <LoadingState shape="line" />}
      {page !== null && page.items.length === 0 && <p className="text-sm text-ink-soft">{what}이 없어요</p>}
      {page !== null && page.items.length > 0 && render(page.items)}
      {failed ? (
        <p className="text-sm text-ink-soft">
          {what}을 불러오지 못했어요.{' '}
          {/* 첫 쪽이 실패하면 그 목록만 다시, 더 보기가 실패하면 그 쪽만 다시 */}
          <button type="button" className="underline" onClick={failed === 'more' ? list.loadMore : list.retry}>
            다시 불러오기
          </button>
        </p>
      ) : page?.nextCursor ? (
        <button type="button" className="w-fit text-sm text-ink-soft underline" disabled={list.loadingMore} onClick={list.loadMore}>
          {list.loadingMore ? '불러오는 중…' : '더 보기'}
        </button>
      ) : null}
    </div>
  );
}

/** 차감 묶음 한 줄: "선불 80,000원 · 윤곽관리 10회권 1회". */
const deductionText = (list: VisitDeduction[]) => list.map((d) =>
  d.unitType === 'amount' ? `선불 ${formatValue('amount', d.amount)}` : `${d.passName ?? '횟수권'} ${formatValue('sessions', d.amount)}`).join(' · ');

/**
 * 시각 · 메뉴(메뉴 없는 예약은 "메뉴 없음"). 지난 방문은 시각 옆에 상태 글자(완료·취소·노쇼·예정)를 붙인다(D-2).
 * 다가오는 예약은 모두 예정이라 붙이지 않는다. 차감이 있으면 "… 차감", 차감취소된 것은 "… 차감취소" 줄을 더한다.
 * ASSUMPTION: 차감취소된 차감도 방문 기록에서 지우지 않고 "차감취소"로 보인다(지갑만 복구되고 방문 기록은 남는다, M6-R30).
 */
function VisitText({ visit: v, showStatus = false }: { visit: Visit; showStatus?: boolean }) {
  const status = showStatus && v.status !== 'voided' ? (v.status as ShownStatus) : undefined;
  const tone = status === 'no_show' ? 'text-critical-text' : status === 'cancelled' ? 'text-ink-soft' : 'text-ink';
  const deducted = deductionText((v.deductions ?? []).filter((d) => !d.cancelled));
  const undone = deductionText((v.deductions ?? []).filter((d) => d.cancelled));
  return (
    <span className="flex flex-col">
      <span className={`text-base font-semibold tabular-nums ${tone}`}>
        {visitTime(v.startsAt)}
        {status && <span className={status === 'no_show' ? '' : 'font-normal text-ink-soft'}> · {VISIT_STATUS_TEXT[status]}</span>}
      </span>
      <span className={`text-sm ${status === 'no_show' ? 'text-critical-text' : 'text-ink-soft'}`}>{v.menu ?? '메뉴 없음'}</span>
      {deducted && <span className="text-sm text-ink-soft tabular-nums">{deducted} 차감</span>}
      {undone && <span className="text-sm text-ink-soft tabular-nums">{undone} 차감취소</span>}
    </span>
  );
}

function ComingCard({ title, text }: { title: string; text: string }) {
  return (
    <DetailSection title={title}>
      <p className="text-sm text-ink-soft">{text}</p>
    </DetailSection>
  );
}
