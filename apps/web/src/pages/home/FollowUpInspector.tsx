// S6-12 보완 카드 상세(홈 오른쪽 칸): [빈칸 채우기]·[다시 보내기]·병합 선택(합치기, 정본 M6-R10). rev.3.1 §5.4-1 ⑤, §4.1-3 ②·4.
// 완료·차감은 승인 때 이미 확정됐다 — 여기서는 사후 문자만 보낸다(확정 차감 기준, 서버가 같은 회차 멱등키로 한 번만 쌓는다).
import type { FollowUpAction } from '@bv/contracts';
import { ActionButton, AlertDialog, Badge, Field, TextField } from '@seed-design/react';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { confirmedText, followUpReason, followUpTitle, type ActionsApi } from '@/features/actions/api';
import { ConfirmTitle } from '@/components/ConfirmTitle';
import { CustomerConflictError } from '@/features/customers/api';
import { formatPhone } from '@/features/customers/model';
import { HttpError } from '@/lib/http';
import { useRetryKey } from '@/lib/retryKey';

const date = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', weekday: 'short', hour: 'numeric', minute: '2-digit',
});
const versionMessage = '그사이 다른 곳에서 내용이 바뀌었어요. 최신 상태를 다시 확인해 주세요.';
const needsText: Record<string, string> = {
  missing_phone: '전화번호를 넣어 주세요.', invalid_phone: '문자를 받을 수 있는 휴대폰 번호인지 확인해 주세요.',
  missing_template: '문자 양식이 아직 없어요. 문자 설정에서 양식을 채운 뒤 다시 보내 주세요.',
  invalid_template: '문자 양식에 고칠 곳이 있어요. 문자 설정에서 고친 뒤 다시 보내 주세요.',
};
const skippedText: Record<string, string> = {
  opted_out: '수신 거부 고객이라 문자는 보내지 않았어요.', landline: '유선번호라 문자는 보내지 않았어요.',
  inactive_customer: '숨긴 고객이라 문자는 보내지 않았어요.',
  missing_owner_phone: '원장 연락 번호가 없어 문자는 보내지 않았어요. 설정 > 매장 정보에서 채워 주세요.',
};
type Notice = { text: string; alert?: boolean };

export function FollowUpInspector({ api, card: latestCard, report }: {
  api: ActionsApi; card: FollowUpAction; report: (notice: Notice, close?: boolean) => void;
}) {
  const [card] = useState(latestCard);
  const asksPhone = card.category === 'missing_phone' || card.category === 'invalid_phone';
  const [phone, setPhone] = useState(card.customerPhone ? formatPhone(card.customerPhone) : '');
  const [notice, notify] = useState<Notice>();
  const [sending, setSending] = useState(false);
  const busy = useRef(false);
  const panel = useRef<HTMLElement>(null);
  const retryKey = useRetryKey();
  useEffect(() => { panel.current?.focus(); }, []);
  const deduction = confirmedText(card.confirmedDeduction);
  const typed = phone.trim();
  const phoneChanged = asksPhone && typed !== '' && typed.replace(/\D/gu, '') !== (card.customerPhone ?? '');
  const canSend = card.kind === 'sms_follow_up' && !sending && (!asksPhone || typed !== '');

  // 병합 선택 카드: 확인 창(되돌릴 수 없음) → 합치기(정본 M6-R10). 끝나면 카드를 닫고 목록을 다시 받는다.
  const [confirmingMerge, setConfirmingMerge] = useState(false);
  const target = card.conflictingCustomer;
  // 남는 고객 version은 확인 창을 처음 열 때 한 번만 읽고, 결과가 정해질 때까지(성공·서버 거절) 그대로 쓴다.
  // 응답을 못 받고 다시 눌러도 같은 본문·같은 키라 서버가 첫 결과를 돌려준다(#291 리뷰 🟡1).
  const mergeVersion = useRef<number | null>(null);
  async function openMerge() {
    if (busy.current || !target) return;
    if (mergeVersion.current !== null) return setConfirmingMerge(true);
    busy.current = true;
    setSending(true);
    notify(undefined);
    try {
      mergeVersion.current = await api.mergeTargetVersion(card);
      setConfirmingMerge(true);
    } catch {
      notify({ alert: true, text: '합칠 고객을 불러오지 못했어요. 다시 시도해 주세요.' });
    } finally {
      busy.current = false;
      setSending(false);
    }
  }
  async function merge() {
    const version = mergeVersion.current;
    if (busy.current || !target || version === null) return;
    busy.current = true;
    setSending(true);
    notify(undefined);
    let settled = true;
    try {
      await api.mergeCustomers(card, version, retryKey.keyFor(JSON.stringify(['merge', card.id, version])));
      retryKey.settle();
      report({ text: `${target.name} 님으로 합쳤어요. 완료 카드는 ${target.name} 님 이름으로 다시 보여요.` }, true);
    } catch (error) {
      settled = error instanceof HttpError && error.status < 500;
      if (settled) retryKey.settle();
      if (error instanceof HttpError && error.code === 'TARGET_CHANGED') {
        report({ alert: true, text: '카드가 생긴 뒤 고객 정보가 바뀌어 합치지 않았어요. 고객 화면에서 확인해 주세요.' }, true);
      } else if (error instanceof HttpError && error.code === 'INVALID_TRANSITION') {
        report({ alert: true, text: '이미 처리된 카드예요. 목록을 새로 불러왔어요.' }, true);
      } else if (error instanceof CustomerConflictError || (error instanceof HttpError && error.code === 'VERSION_CONFLICT')) {
        report({ alert: true, text: versionMessage }, true);
      } else if (!settled) notify({ alert: true, text: '합친 결과를 확인하지 못했어요. 다시 눌러 주세요.' });
      else notify({ alert: true, text: '합치지 못했어요. 다시 시도해 주세요.' });
    } finally {
      if (settled) mergeVersion.current = null;
      busy.current = false;
      setSending(false);
      setConfirmingMerge(false);
    }
  }

  async function send() {
    if (!canSend || busy.current) return;
    busy.current = true;
    setSending(true);
    notify(undefined);
    const body = { action: 'submit_fill_in' as const, cardVersion: card.cardVersion, customerVersion: card.customerVersion,
      ...(phoneChanged && { customerPhone: typed }) };
    try {
      const result = await api.fillIn(card.id, body, retryKey.keyFor(JSON.stringify([card.id, body])));
      retryKey.settle();
      if (result.outcome === 'failed') report({ alert: true, text: '완료가 되돌려져 문자를 보내지 않았어요.' }, true);
      else if (result.outcome !== 'follow_up') report({ alert: true, text: versionMessage }, true);
      else if (result.cardStatus === 'pending') {
        // 번호를 저장했으면 고객 version이 바뀌었다 — 목록을 새로 받아 이어서 고치게 한다.
        const text = needsText[result.message.reason ?? ''] ?? '빠진 정보를 채워 주세요.';
        if (phoneChanged) report({ alert: true, text }, true);
        else notify({ alert: true, text });
      } else report({ text: result.message.status === 'skipped'
        ? skippedText[result.message.reason ?? ''] ?? '문자는 보내지 않았어요.'
        : '사후 문자를 보낼 준비를 했어요.' }, true);
    } catch (error) {
      if (error instanceof HttpError && error.status < 500) retryKey.settle();
      if (error instanceof HttpError && error.code === 'VERSION_CONFLICT') report({ alert: true, text: versionMessage }, true);
      else if (error instanceof HttpError && error.code === 'PHONE_IN_USE') notify({ alert: true, text: '다른 고객이 쓰는 번호예요. 고객 화면에서 확인해 주세요.' });
      else if (error instanceof HttpError && error.status === 422) notify({ alert: true, text: '전화번호를 다시 확인해 주세요.' });
      else notify({ alert: true, text: '보낸 결과를 확인하지 못했어요. 다시 시도해 주세요.' });
    } finally { busy.current = false; setSending(false); }
  }

  return (
    <aside ref={panel} tabIndex={-1} aria-label="보완 카드 상세" className="min-w-0 border-t border-line md:border-t-0 md:border-l">
      <h2 className="border-b border-line bg-neutral-weak px-4 py-3 text-base font-bold">상세</h2>
      <div className="space-y-4 p-4">
        <Badge.Root tone={card.kind === 'choice' ? 'warning' : 'brand'} variant="weak" size="large">
          <Badge.Label className="text-sm">{followUpTitle[card.category]}</Badge.Label>
        </Badge.Root>
        <p className="text-base font-bold">{card.customerName}</p>
        <p className="text-sm text-ink-soft">{[date.format(new Date(card.appointmentStartAt)), card.menuName, '관리 완료'].filter(Boolean).join(' · ')}</p>
        <p className="text-sm">{followUpReason[card.category]}</p>
        {deduction && <p className="text-sm"><span className="font-bold">승인한 차감</span> {deduction}</p>}
        {card.kind === 'choice' ? (
          <>
            <p className="text-sm text-ink-soft">
              {target?.name}
              {target?.phone && `(${formatPhone(target.phone)})`} 고객과 번호가 같아요.
              같은 손님이면 합치고, 아니면 완료 카드에서 다른 번호로 다시 수락해 주세요.
            </p>
            {notice && <p role={notice.alert ? 'alert' : 'status'} className="text-sm text-critical-text">{notice.text}</p>}
            {target && (
              <ActionButton variant="brandSolid" size="large" className="w-full rounded-lg" disabled={sending} onClick={() => void openMerge()}>
                {target.name} 님과 합치기
              </ActionButton>
            )}
            {target && confirmingMerge && (
              <AlertDialog.Root open onOpenChange={(open) => { if (!open && !sending) setConfirmingMerge(false); }}>
                <AlertDialog.Backdrop />
                <AlertDialog.Positioner>
                  <AlertDialog.Content>
                    <AlertDialog.Header>
                      <ConfirmTitle disabled={sending}>{target.name}{target.phone && `(${formatPhone(target.phone)})`} 고객과 합칠까요?</ConfirmTitle>
                      <AlertDialog.Description>
                        {card.customerName} 님의 예약·기록·지갑·문자를 {target.name} 님에게 옮기고, {card.customerName} 님은 숨겨요.
                        {!target.active && ` 숨겨 둔 ${target.name} 님은 다시 보이게 돼요.`} 되돌릴 수 없어요.
                      </AlertDialog.Description>
                    </AlertDialog.Header>
                    <AlertDialog.Footer className="gap-[5px]">
                      <AlertDialog.Action asChild>
                        <ActionButton variant="neutralWeak" size="large" flexGrow={1} disabled={sending}>그만두기</ActionButton>
                      </AlertDialog.Action>
                      <ActionButton variant="neutralSolid" size="large" flexGrow={1} loading={sending} onClick={() => void merge()}>
                        합치기
                      </ActionButton>
                    </AlertDialog.Footer>
                  </AlertDialog.Content>
                </AlertDialog.Positioner>
              </AlertDialog.Root>
            )}
          </>
        ) : (
          <>
            {asksPhone ? (
              <Field.Root>
                <Field.Header><Field.Label>전화번호</Field.Label></Field.Header>
                <TextField.Root size="large">
                  <TextField.Input type="tel" value={phone} disabled={sending} onChange={(event) => setPhone(event.target.value)} />
                </TextField.Root>
              </Field.Root>
            ) : card.customerPhone && <p className="text-sm"><span className="font-bold">받는 번호</span> {formatPhone(card.customerPhone)}</p>}
            {card.messagePreview && (
              <section aria-label="보낼 문자">
                <h3 className="font-bold">보낼 문자</h3>
                <p className="mt-2 whitespace-pre-wrap rounded-lg border border-line bg-neutral-weak px-3 py-2 text-sm leading-relaxed">{card.messagePreview}</p>
              </section>
            )}
            {(card.category === 'missing_template' || card.category === 'invalid_template') && (
              <Link to="/settings/templates" className="text-sm font-semibold text-brand-text underline">문자 양식 고치러 가기</Link>
            )}
            {notice && <p role={notice.alert ? 'alert' : 'status'} className="text-sm text-critical-text">{notice.text}</p>}
            <ActionButton variant="brandSolid" size="large" className="w-full rounded-lg" disabled={!canSend} loading={sending} onClick={() => void send()}>
              {card.category === 'phone_changed' ? '새 번호로 보내기' : '사후 문자 보내기'}
            </ActionButton>
          </>
        )}
      </div>
    </aside>
  );
}
