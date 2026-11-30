import type { CompletionAction, CompletionPreviewRequest, CompletionResolveRequest, CompletionWalletOverride } from '@bv/contracts';
import {
  ActionButton, Badge, Field, QuantityPicker, SegmentedControl, SegmentedControlItemHiddenInput, TextField,
} from '@seed-design/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { EmptyState, ErrorState } from '@/components/states/DataState';
import { deductionText, expectedDeduction, type ActionsApi } from '@/features/actions/api';
import { createMockActions } from '@/features/actions/mockApi';
import { HttpError } from '@/lib/http';
import { useRetryKey } from '@/lib/retryKey';
import { useLoad } from '@/lib/useLoad';

const date = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', weekday: 'short', hour: 'numeric', minute: '2-digit',
});
const versionMessage = '그사이 다른 곳에서 내용이 바뀌었어요. 최신 상태를 다시 확인해 주세요.';
const warningText: Record<string, string> = {
  MENU_MISMATCH: '메뉴 불일치', INSUFFICIENT_BALANCE: '잔액 부족', INVALID_OVERRIDE: '차감 방법을 다시 골라 주세요',
  missing_phone: '전화번호를 채워 주세요', missing_template: '사후 문자 문구가 없어요',
};
type Notice = { text: string; alert?: boolean };

export function CompletionHomePreview({ api: supplied }: { api?: ActionsApi }) {
  const [api] = useState(() => supplied ?? createMockActions());
  const { state, reload } = useLoad(api.list);
  const [selected, select] = useState<string>();
  const [notice, notify] = useState<Notice>();
  // 선택 카드 테두리: 명세의 연보라 1px(purple-300)에 맞는 역할 토큰이 없어 brand-text 30%로 근사한다(PR 토큰 차이 표).
  const cards = state.status === 'ok' ? state.data.items.filter((item) => item.kind === 'completion_cycle') : [];
  const card = cards.find(({ id }) => id === selected);
  return (
    <div className="px-4 py-6 md:px-6">
      {/* 웹 시트 12px 곡률, 안쪽은 1px 선으로만 나눈다(디자인 가이드 §3.2). */}
      <div className="grid items-start overflow-hidden rounded-xl border border-line md:grid-cols-[7fr_5fr]">
        <section aria-labelledby="completion-queue-heading">
          <h1 id="completion-queue-heading" className="border-b border-line bg-neutral-weak px-4 py-3 text-base font-bold">
            내가 허가할 일 <span className="ml-2 tabular-nums text-brand-text">{cards.length}</span>
          </h1>
          {notice && <p role={notice.alert ? 'alert' : 'status'} className="border-b border-line px-4 py-3 text-sm">{notice.text}</p>}
          {state.status === 'loading' && <p role="status" className="p-4 text-sm">불러오는 중이에요.</p>}
          {state.status === 'error' && <ErrorState onRetry={reload} />}
          {state.status === 'ok' && (cards.length === 0 ? <EmptyState title="대기 중인 완료 카드가 없어요" /> : (
            <ul className="divide-y divide-line">
              {cards.map((item) => (
                <li key={item.id}>
                  <button type="button" aria-expanded={item.id === selected} onClick={() => { select(item.id); notify(undefined); }}
                    className={`block min-h-20 w-full px-4 py-3 text-left ${item.id === selected ? 'bg-brand-weak ring-1 ring-inset ring-brand-text/30' : 'hover:bg-neutral-weak'}`}>
                    <span className="flex flex-wrap items-center gap-x-2 text-sm">
                      <strong className="text-base">{item.customerName}</strong> {item.menuName}
                      <time dateTime={item.appointmentStartAt} className="tabular-nums text-ink-soft">{date.format(new Date(item.appointmentStartAt))}</time>
                      <span className="hidden text-sm font-semibold text-brand-text lg:inline">종료 5분 전 자동 준비</span>
                    </span>
                    <span className="mt-1 block text-sm text-ink-soft">{item.deduction.needsChoice ? '차감 방법을 골라 주세요' : deductionText(item.deduction)}</span>
                  </button>
                </li>
              ))}
            </ul>
          ))}
        </section>
        {card && <Inspector key={card.id} api={api} card={card} report={(result, close) => {
          notify(result);
          if (close) { select((id) => id === card.id ? undefined : id); reload(); }
        }} />}
        {!card && cards.length > 0 && (
          <p className="hidden border-l border-line p-4 text-sm text-ink-soft md:block">카드를 고르면 차감과 사후 문자를 확인할 수 있어요.</p>
        )}
      </div>
    </div>
  );
}

function Inspector({ api, card, report }: { api: ActionsApi; card: CompletionAction; report: (notice: Notice, close?: boolean) => void }) {
  const [name, setName] = useState<string>();
  const [phone, setPhone] = useState<string>();
  const [method, setMethod] = useState('');
  const [passPick, setPassPick] = useState<string>();
  const [quantity, setQuantity] = useState('1');
  // 시안처럼 평소엔 차감 요약 + [변경]만. 차감 방법을 정해야 하는 카드는 처음부터 펼친다.
  const [editing, setEditing] = useState(false);
  const choosing = !!card.deduction.needsChoice;
  const [revision, refresh] = useState(0);
  const [notice, notify] = useState<Notice>();
  const [sending, setSending] = useState(false);
  const busy = useRef(false);
  const panel = useRef<HTMLElement>(null);
  const retryKey = useRetryKey();
  useEffect(() => { panel.current?.focus(); }, []);
  const { state: contactState } = useLoad(useCallback(() => api.contact(card), [api, card]));
  const contact = contactState.status === 'ok' ? contactState.data : undefined;
  const passId = passPick ?? contact?.passes[0]?.id;
  const draft = useMemo<CompletionPreviewRequest>(() => {
    let walletOverride: CompletionWalletOverride | undefined;
    if (method === 'pass' && passId) walletOverride = { instrument: 'pass', passId, sessions: Number(quantity) };
    if (method === 'prepaid') walletOverride = { instrument: 'prepaid', amount: Number(quantity) };
    if (method === 'skipped') walletOverride = { instrument: 'skipped' };
    // 빈 번호는 보내지 않는다: 서버는 customerPhone: null을 "고객 번호 지우기"로 저장한다(S6 승인 → 고객 수정).
    // 번호가 없으면 서버가 완료·차감을 확정하고 문자는 보완 카드로 넘긴다.
    return { cardVersion: card.cardVersion, customerVersion: card.customerVersion, customerName: name,
      customerPhone: phone?.trim() ? phone : undefined, walletOverride };
  }, [card.cardVersion, card.customerVersion, name, phone, method, passId, quantity]);
  // 입력이 멈춘 뒤 300ms에 미리 보기를 부른다 — 글자마다 서버를 부르지 않게.
  const [input, setInput] = useState(draft);
  useEffect(() => {
    const timer = setTimeout(() => setInput(draft), 300);
    return () => clearTimeout(timer);
  }, [draft]);
  const load = useCallback(async () => {
    try { return { input, revision, preview: await api.preview(card.id, input) }; }
    catch (error) {
      if (error instanceof HttpError && error.code === 'VERSION_CONFLICT') return { input, revision, changed: true };
      throw error;
    }
  }, [api, card.id, input, revision]);
  const { state, reload } = useLoad(load);
  const current = state.status === 'ok' && state.data.input === input && state.data.revision === revision ? state.data : undefined;
  const preview = current?.preview;
  const plan = preview?.deduction;
  const expected = plan && expectedDeduction(plan);
  const positive = /^\d+$/.test(quantity) && Number.isSafeInteger(Number(quantity)) && Number(quantity) >= 1;
  const quantityValid = method === 'pass' ? positive && !!passId : method === 'prepaid' ? positive : true;
  const canApprove = !!expected && !plan?.needsChoice && quantityValid && input === draft && !sending;

  async function approve() {
    if (!canApprove || !preview || !expected || busy.current) return;
    busy.current = true;
    setSending(true);
    notify(undefined);
    const body: CompletionResolveRequest = { ...input, action: 'approve', completionStep: 'all', cardVersion: preview.cardVersion,
      customerVersion: preview.customerVersion, expectedDeduction: expected };
    try {
      const result = await api.resolve(card.id, body, retryKey.keyFor(JSON.stringify([card.id, body])));
      retryKey.settle();
      if (result.outcome === 'needs_input') report({ alert: true, text: '같은 번호의 고객이 있어요. 전화번호를 다시 확인해 주세요.' });
      else if (result.outcome === 'failed') report({ alert: true, text: '예약이 바뀌어 처리하지 못했어요.' }, true);
      else report({ text: result.message.status === 'needs_input'
        ? '예약을 완료했어요. 문자를 보내려면 빠진 정보를 채워 주세요.'
        : result.message.status === 'skipped' ? '예약을 완료했어요. 문자는 보내지 않았어요.' : '예약을 완료하고 문자를 보낼 준비를 했어요.' }, true);
    } catch (error) {
      if (error instanceof HttpError && error.status < 500) retryKey.settle();
      if (error instanceof HttpError && error.code === 'VERSION_CONFLICT') report({ alert: true, text: versionMessage }, true);
      else if (error instanceof HttpError && error.code === 'COMPLETION_PREVIEW_REQUIRED') {
        notify({ alert: true, text: '차감안이 바뀌었어요. 새 차감안과 문자를 확인한 뒤 다시 허가해 주세요.' });
        refresh((value) => value + 1);
      } else notify({ alert: true, text: '허가 결과를 확인하지 못했어요. 다시 시도해 주세요.' });
    } finally { busy.current = false; setSending(false); }
  }

  return (
    <aside ref={panel} tabIndex={-1} aria-label="완료 카드 상세" className="min-w-0 border-t border-line md:border-t-0 md:border-l">
      <h2 className="border-b border-line bg-neutral-weak px-4 py-3 text-base font-bold">상세</h2>
      <div className="space-y-4 p-4">
        <Badge.Root tone="brand" variant="weak" size="large"><Badge.Label className="text-sm">종료 5분 전 자동 준비</Badge.Label></Badge.Root>
        <p className="text-sm text-ink-soft">{[date.format(new Date(card.appointmentStartAt)), card.menuName, '관리 완료'].filter(Boolean).join(' · ')}</p>
        <fieldset disabled={sending} className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <TextBox label="고객 이름" value={name ?? card.customerName} onChange={setName} />
            <TextBox label="전화번호" type="tel" value={phone ?? contact?.phone ?? ''} onChange={setPhone} />
          </div>
          {phone !== undefined && !phone.trim() && contact?.phone && <p className="text-sm text-ink-soft">비워 두면 저장된 번호를 그대로 써요.</p>}
          <section className="border-t border-line pt-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-bold">지갑 차감</h3>
              {!choosing && <ActionButton type="button" variant="ghost" size="small" aria-expanded={editing} onClick={() => setEditing((open) => !open)}>{editing ? '접기' : '변경'}</ActionButton>}
            </div>
            <p className="mt-1 text-sm">{plan?.needsChoice ? '차감 방법을 골라 주세요.' : plan ? deductionText(plan) : deductionText(card.deduction)}</p>
            {(editing || choosing) && (
              <div className="mt-3 space-y-3">
                <SegmentedControl.Root aria-label="차감 방법" value={method || 'auto'} className="w-full" onValueChange={(next) => {
                  setMethod(next === 'auto' ? '' : next); setQuantity(next === 'prepaid' ? '30000' : '1');
                }}>
                  <SegmentedControl.Indicator />
                  {([['auto', '추천'], ['pass', '횟수권'], ['prepaid', '선불금'], ['skipped', '생략']] as const).map(([value, label]) => (
                    <SegmentedControl.Item key={value} value={value} disabled={value === 'pass' && !contact?.passes.length}>
                      <SegmentedControlItemHiddenInput />{label}
                    </SegmentedControl.Item>
                  ))}
                </SegmentedControl.Root>
                {method === 'pass' && contact && contact.passes.length > 1 && (
                  <SegmentedControl.Root aria-label="횟수권" value={passId} className="w-full" onValueChange={setPassPick}>
                    <SegmentedControl.Indicator />
                    {contact.passes.map((item) => <SegmentedControl.Item key={item.id} value={item.id}><SegmentedControlItemHiddenInput />{item.name}</SegmentedControl.Item>)}
                  </SegmentedControl.Root>
                )}
                {method === 'pass' && (
                  <div className="flex items-center gap-3 text-sm">
                    <span id="pass-sessions">차감 횟수</span>
                    <QuantityPicker.Root aria-labelledby="pass-sessions" value={Number(quantity)} min={1} max={99} onValueChange={(next) => setQuantity(String(next))}>
                      <QuantityPicker.DecrementButton aria-label="1회 줄이기" icon={<span aria-hidden>−</span>} />
                      <QuantityPicker.ValueDisplay />
                      <QuantityPicker.IncrementButton aria-label="1회 늘리기" icon={<span aria-hidden>+</span>} />
                      <QuantityPicker.HiddenInput />
                    </QuantityPicker.Root>
                  </div>
                )}
                {method === 'prepaid' && <TextBox label="차감 금액(원)" inputMode="numeric" value={quantity} onChange={setQuantity}
                  error={quantityValid ? undefined : '1원 이상으로 적어 주세요.'} />}
              </div>
            )}
          </section>
        </fieldset>
        <section className="border-t border-line pt-4" aria-label="사후 문자 미리 보기">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="font-bold">사후 문자 미리 보기</h3>
            {preview?.messageType && <span className="text-sm tabular-nums text-brand-text">{preview.byteLength}바이트 · {preview.messageType}</span>}
          </div>
          {state.status === 'error' ? <ErrorState title="문자를 불러오지 못했어요" onRetry={reload} />
            : current?.changed ? <ErrorState title={versionMessage} description="새로 불러온 뒤 다시 확인해 주세요." onRetry={() => report({ alert: true, text: versionMessage }, true)} />
            : !preview ? <p role="status" className="mt-2 text-sm">미리 보기를 불러오는 중이에요.</p>
            : <p className="mt-2 whitespace-pre-wrap rounded-lg border border-line bg-neutral-weak px-3 py-2 text-sm leading-relaxed">{preview.renderedPreview || '지금은 문자 내용을 볼 수 없어요.'}</p>}
          <div className="mt-2 flex flex-wrap gap-2">
            {preview?.warnings.map(({ code, projectedBalance }) => <Badge.Root key={code} tone={code === 'INSUFFICIENT_BALANCE' ? 'critical' : 'warning'} variant="weak" size="large">
              <Badge.Label className="text-sm">{warningText[code] ?? '문자 내용을 확인해 주세요'}{projectedBalance !== undefined && ` · 차감 후 ${projectedBalance.toLocaleString('ko-KR')}원`}</Badge.Label>
            </Badge.Root>)}
            {preview?.missingVariables.map((field) => <span key={field} className="text-sm text-critical-text">{field}을 채워 주세요.</span>)}
          </div>
        </section>
        {notice && <p role={notice.alert ? 'alert' : 'status'} className="text-sm text-critical-text">{notice.text}</p>}
        <ActionButton variant="brandSolid" size="large" className="w-full rounded-lg" disabled={!canApprove} onClick={approve}>전부 허가</ActionButton>
      </div>
    </aside>
  );
}

function TextBox({ label, value, onChange, error, ...input }: {
  label: string; value: string; onChange: (value: string) => void; error?: string;
  type?: string; inputMode?: 'numeric';
}) {
  return (
    <Field.Root invalid={!!error}>
      <Field.Header><Field.Label>{label}</Field.Label></Field.Header>
      <TextField.Root size="large"><TextField.Input {...input} value={value} onChange={(event) => onChange(event.target.value)} /></TextField.Root>
      {error && <Field.Footer><Field.ErrorMessage>{error}</Field.ErrorMessage></Field.Footer>}
    </Field.Root>
  );
}
