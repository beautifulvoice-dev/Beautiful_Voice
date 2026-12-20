import type { CustomerLinkCard, LinkCustomerRequest, LinkCustomerResult } from '@bv/contracts';
import { validateNewCustomer } from '@bv/customers';
import { ActionButton, Badge, Field, TextField } from '@seed-design/react';
import { useEffect, useRef, useState } from 'react';
import { http, HttpError, isRecord, NetworkError, sessionPath } from '@/lib/http';

const date = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', weekday: 'short', hour: 'numeric', minute: '2-digit',
});
const when = (iso: string) => date.format(new Date(iso));

export function CustomerLinkRow({ card }: { card: CustomerLinkCard }) {
  return <span className="flex flex-wrap items-center gap-2 text-sm">
    <Badge.Root tone="warning" variant="weak" size="medium"><Badge.Label>손님 확인</Badge.Label></Badge.Root>
    <strong className="text-base">{card.guestName}</strong>
    <time dateTime={card.startAt}>{when(card.startAt)}</time>
  </span>;
}

export async function linkCustomer(id: string, body: LinkCustomerRequest, idempotencyKey: string) {
  const result = await http.send<LinkCustomerResult>('POST', sessionPath('actions', id, 'link-customer'), { body, idempotencyKey, envelope: true });
  if (!isRecord(result) || result.outcome !== (body.choice.kind === 'later' ? 'later' : 'linked')) throw new NetworkError();
  return result;
}

function invalidField(error: HttpError, field: string) {
  return Array.isArray(error.details.fields) && error.details.fields.some((entry: unknown) =>
    isRecord(entry) && (entry.field === field || entry.field === `choice.${field}`));
}

export type PendingLink = { id: string; label: string; body: LinkCustomerRequest; key: string; sending: boolean; unknown?: boolean };

export function CustomerLinkInspector({ card, pending, onSubmit, onRetry }: {
  card: CustomerLinkCard;
  pending?: PendingLink;
  onSubmit: (body: LinkCustomerRequest, onError: (error: unknown) => void) => void;
  onRetry: (onError: (error: unknown) => void) => void;
}) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { panel.current?.focus(); }, []);
  const [create, setCreate] = useState(false);
  const [candidate, setCandidate] = useState('');
  const [name, setName] = useState(card.guestName);
  const [phone, setPhone] = useState('');
  const [errors, setErrors] = useState<{ name?: string; phone?: string; banner?: string }>({});

  function showError(error: unknown) {
    if (error instanceof HttpError) {
      const name = invalidField(error, 'name') ? '이름을 확인해 주세요.' : undefined;
      const phone = error.code === 'PHONE_IN_USE' ? '이미 등록된 전화번호예요.'
        : invalidField(error, 'phone') ? '전화번호 형식을 확인해 주세요.' : undefined;
      if (name || phone) {
        setErrors({ name, phone });
        return;
      }
    }
    setErrors({ banner: '고객을 연결하지 못했어요. 다시 시도해 주세요.' });
  }

  function choose(choice: LinkCustomerRequest['choice']) {
    setErrors({});
    onSubmit({ cardVersion: card.cardVersion, choice }, showError);
  }

  function createCustomer() {
    const value = validateNewCustomer({ name, phone: phone || null });
    if (!value.ok) {
      setErrors({
        name: value.errors.some((entry) => entry.field === 'name') ? '이름을 적어 주세요.' : undefined,
        phone: value.errors.some((entry) => entry.field === 'phone') ? '전화번호 형식을 확인해 주세요.' : undefined,
      });
      return;
    }
    choose({ kind: 'create', name: value.value.name, phone: value.value.phone });
  }

  return (
    <aside ref={panel} tabIndex={-1} aria-label="손님 확인 카드 상세" className="border-t border-line md:border-l md:border-t-0">
      <h2 className="border-b border-line bg-neutral-weak px-4 py-3 text-base font-bold">손님 확인</h2>
      <div className="space-y-4 p-4">
        <p className="text-sm"><strong>{card.guestName}</strong> · {when(card.startAt)}</p>
        <p className="text-sm text-ink-soft">캘린더에 들어간 네이버 예약이에요. 예약에 연결할 손님을 골라 주세요.</p>
        {(pending?.unknown || errors.banner) && <p role="alert" className="text-sm text-critical-text">
          {pending?.unknown ? '저장 결과를 확인하지 못했어요. 다시 확인해 주세요.' : errors.banner}
        </p>}
        <fieldset disabled={!!pending} className="space-y-3">
          {!create && card.candidates.length > 0 && <fieldset className="space-y-2">
            <legend className="text-sm font-semibold">기존 고객 고르기</legend>
            {card.candidates.map((person) => <label key={person.id} className="flex min-h-11 items-center gap-2 text-sm">
              <input type="radio" name={`link-customer-${card.id}`} checked={candidate === person.id}
                onChange={() => { setCandidate(person.id); setCreate(false); setErrors({}); }} />
              {person.name} · {person.phoneTail ? `전화번호 끝 ${person.phoneTail}` : '전화번호 없음'}
            </label>)}
          </fieldset>}
          {create && <>
            <Field.Root invalid={!!errors.name}>
              <Field.Label>이름</Field.Label>
              <TextField.Root><TextField.Input value={name} onChange={(event) => { setName(event.target.value); setErrors({}); }} /></TextField.Root>
              {errors.name && <Field.ErrorMessage>{errors.name}</Field.ErrorMessage>}
            </Field.Root>
            <Field.Root invalid={!!errors.phone}>
              <Field.Label>전화번호 (선택)</Field.Label>
              <TextField.Root><TextField.Input type="tel" value={phone} onChange={(event) => { setPhone(event.target.value); setErrors({}); }} /></TextField.Root>
              {errors.phone && <Field.ErrorMessage>{errors.phone}</Field.ErrorMessage>}
            </Field.Root>
          </>}
          <div className="grid gap-2">
            {create ? <>
              <ActionButton type="button" variant="brandSolid" size="large" loading={pending?.sending} disabled={pending?.sending} onClick={createCustomer}>등록하고 연결</ActionButton>
              <ActionButton type="button" variant="neutralWeak" size="medium" onClick={() => { setCreate(false); setErrors({}); }}>취소</ActionButton>
            </>
              : <>
                {candidate && <ActionButton type="button" variant="brandSolid" size="large" onClick={() => choose({ kind: 'existing', customerId: candidate })}>선택한 고객 연결</ActionButton>}
                <ActionButton type="button" variant="neutralWeak" size="medium" onClick={() => { setCreate(true); setCandidate(''); setErrors({}); }}>새 고객으로 등록</ActionButton>
              </>}
            <ActionButton type="button" variant="ghost" size="medium" onClick={() => choose({ kind: 'later' })}>나중에</ActionButton>
          </div>
        </fieldset>
        {pending?.unknown && <ActionButton type="button" variant="brandSolid" size="large" loading={pending.sending}
          disabled={pending.sending} onClick={() => onRetry(showError)}>다시 확인</ActionButton>}
      </div>
    </aside>
  );
}
