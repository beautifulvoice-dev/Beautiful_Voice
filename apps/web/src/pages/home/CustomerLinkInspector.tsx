import type { CustomerLinkCard, LinkCustomerRequest, LinkCustomerResult } from '@bv/contracts';
import { validateNewCustomer } from '@bv/customers';
import { ActionButton, Badge, Field, TextField } from '@seed-design/react';
import { useEffect, useRef, useState } from 'react';
import { http, HttpError, isRecord, NetworkError, sessionPath } from '@/lib/http';
import { useRetryKey } from '@/lib/retryKey';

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

export function CustomerLinkInspector({ card, send = linkCustomer, onFinished, onChanged }: {
  card: CustomerLinkCard;
  send?: typeof linkCustomer;
  onFinished: (text: string, error?: boolean) => void;
  onChanged: () => void;
}) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { panel.current?.focus(); }, []);
  const [create, setCreate] = useState(false);
  const [candidate, setCandidate] = useState('');
  const [name, setName] = useState(card.guestName);
  const [phone, setPhone] = useState('');
  const [errors, setErrors] = useState<{ name?: string; phone?: string; banner?: string }>({});
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState<LinkCustomerRequest>();
  const sending = useRef(false);
  const key = useRetryKey();

  async function submit(body: LinkCustomerRequest) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setErrors({});
    try {
      const result = await send(card.id, body, key.keyFor(JSON.stringify([card.id, body])));
      key.settle();
      onFinished(result.outcome === 'later' ? '고객 확인 카드를 닫았어요. 예약은 그대로 남아요.' : '예약에 고객을 연결했어요.');
    } catch (error) {
      if (error instanceof NetworkError || (error instanceof HttpError && error.status >= 500)) {
        setRetry(body);
        setErrors({ banner: '저장 결과를 확인하지 못했어요. 다시 확인해 주세요.' });
        return;
      }
      key.settle();
      setRetry(undefined);
      if (error instanceof HttpError) {
        if (error.code === 'INVALID_TRANSITION' || error.status === 404) {
          onFinished('그사이 예약이 바뀌었거나 이미 처리됐어요. 목록을 다시 불러왔어요.', true);
          return;
        }
        if (error.code === 'VERSION_CONFLICT') {
          setErrors({ banner: '그사이 카드 내용이 바뀌었어요. 다시 불러올게요.' });
          onChanged();
          return;
        }
        const name = invalidField(error, 'name') ? '이름을 확인해 주세요.' : undefined;
        const phone = error.code === 'PHONE_IN_USE' ? '이미 등록된 전화번호예요.'
          : invalidField(error, 'phone') ? '전화번호 형식을 확인해 주세요.' : undefined;
        if (name || phone) {
          setErrors({ name, phone });
          return;
        }
      }
      setErrors({ banner: '고객을 연결하지 못했어요. 다시 시도해 주세요.' });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  function choose(choice: LinkCustomerRequest['choice']) {
    void submit({ cardVersion: card.cardVersion, choice });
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
        {errors.banner && <p role="alert" className="text-sm text-critical-text">{errors.banner}</p>}
        <fieldset disabled={busy || !!retry} className="space-y-3">
          {card.candidates.length > 0 && <fieldset className="space-y-2">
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
            {create ? <ActionButton type="button" variant="brandSolid" size="large" onClick={createCustomer}>등록하고 연결</ActionButton>
              : <>
                {candidate && <ActionButton type="button" variant="brandSolid" size="large" onClick={() => choose({ kind: 'existing', customerId: candidate })}>선택한 고객 연결</ActionButton>}
                <ActionButton type="button" variant="neutralWeak" size="medium" onClick={() => { setCreate(true); setCandidate(''); setErrors({}); }}>새 고객으로 등록</ActionButton>
              </>}
            <ActionButton type="button" variant="ghost" size="medium" onClick={() => choose({ kind: 'later' })}>나중에</ActionButton>
          </div>
        </fieldset>
        {retry && <ActionButton type="button" variant="brandSolid" size="large" loading={busy} disabled={busy}
          onClick={() => void submit(retry)}>다시 확인</ActionButton>}
      </div>
    </aside>
  );
}
