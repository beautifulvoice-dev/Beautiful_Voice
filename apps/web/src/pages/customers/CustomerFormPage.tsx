// 고객 등록·수정 (CUS-1·2, BEA-172). 이름만 필수, 전화번호는 권장.
// 같은 이름 고객이 있으면 저장 전에 "같은 이름의 고객이 있어요"로 확인을 받는다. 자동으로 합치지 않는다(CUS-2).
// 디자인(W5 "+ 고객: 시트"): 등록은 고객 목록 위 시트(CustomersPage)에서 이 폼을 쓰고, 수정("정보 고치기")은 이 화면.
// rev.3.1(BEA-227 ⑤, 설계 F3·F4): 같은 매장 같은 번호는 409 → 전화번호 칸 아래 안내 + [그 고객 보기]/[복구하고 보기].
// 수정 화면에서는 [이 고객과 합치기]도 — 확인 창(되돌릴 수 없음) 뒤 POST merges, 남는 고객 화면으로(정본 M6-R10, 설계 D3 A).
// 등록 창 "특이사항"은 첫 기록(firstNote), 수정 창에는 없다(기록은 상세에서 쌓는다). "거주지"는 neighborhood로 저장(D1·D10).
import { validateNewCustomer, type CustomerErrorCode, type CustomerField, type FieldError } from '@bv/customers';
import type { Candidate } from '@bv/customers/duplicates';
import { ActionButton, AlertDialog, Callout, ResponsiveDialog } from '@seed-design/react';
import { useCallback, useEffect, useId, useState, type ReactNode, type SyntheticEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { ConfirmTitle } from '@/components/ConfirmTitle';
import { DateField } from '@/components/DateTimeFields';
import { EmptyState, ErrorState, LoadingState } from '@/components/states/DataState';
import { CustomerConflictError, CustomerPhoneInUseError, CustomerValidationError, useCustomerApi } from '@/features/customers/api';
import { formatPhone, shopToday, type Customer } from '@/features/customers/model';
import { NetworkError } from '@/lib/http';
import { useRetryKey } from '@/lib/retryKey';
import { useLoad } from '@/lib/useLoad';

const ERROR_TEXT: Record<CustomerErrorCode, string> = {
  NAME_REQUIRED: '이름을 입력해 주세요.',
  PHONE_INVALID_CHARACTERS: '전화번호에는 숫자와 - 만 쓸 수 있어요.',
  PHONE_INVALID_FORMAT: '전화번호 형식이 맞지 않아요. 예: 010-1234-5678',
  BIRTHDATE_INVALID: '생년월일은 실제 날짜로 적어 주세요. 예: 1990-01-31',
};

/** 달력 칸에 날짜를 덜 입력하면 브라우저가 값을 빈 문자열로 준다 — 지운 것과 구분해 저장을 막는다(#52 리뷰). */

/** 저장 실패 문구(설계 05 오류와 문구). 응답을 못 받았으면 같은 내용으로 다시 시도 — 같은 키라 두 번 저장되지 않는다. */
const FAILED_TEXT = {
  failed: '저장 결과를 확인하지 못했어요. 같은 내용으로 다시 시도해 주세요.',
  conflict: '그사이 다른 곳에서 바뀌었어요. 다시 불러와 확인해 주세요.',
  rejected: '저장하지 못했어요. 다시 시도해 주세요.',
} as const;

const HINT_TEXT: Record<Candidate['hint'], string> = {
  same_phone: '전화번호도 같아요 — 이미 등록된 고객일 수 있어요',
  different_phone: '전화번호가 달라요',
  phone_missing: '전화번호로 구분할 수 없어요',
};

/** /customers/:id/edit — 고객 정보 고치기 화면. */
export function CustomerFormPage() {
  const { id } = useParams();
  const api = useCustomerApi();
  const load = useCallback(() => (id ? api.get(id) : Promise.resolve(null)), [api, id]);
  const { state, reload } = useLoad(load);

  if (state.status === 'loading') return <LoadingState />;
  if (state.status === 'error') return <ErrorState onRetry={reload} />;
  if (id && !state.data) return <EmptyState title="없는 고객이에요" />;
  return (
    <div className="flex flex-col gap-4 px-4 pt-6 pb-8 md:max-w-lg">
      <Link to={id ? `/customers/${id}` : '/customers'} className="text-sm text-ink-soft">
        ‹ {id ? '고객 상세' : '고객 목록'}
      </Link>
      <h1 className="text-lg font-bold text-ink">{state.data ? '정보 고치기' : '고객 등록'}</h1>
      <CustomerForm key={id ?? 'new'} initial={state.data} cancelTo={id ? `/customers/${id}` : '/customers'} />
    </div>
  );
}

const FIELD_LABEL = { name: '이름', phone: '전화번호', birthdate: '생년월일', neighborhood: '거주지' } as const;

/**
 * 고객 입력 폼. 화면(수정)과 시트(등록)가 같이 쓴다.
 * @param onCancel 시트에서 "취소"를 누르면 부른다. 없으면 cancelTo로 가는 링크.
 */
export function CustomerForm({
  initial: loaded,
  onCancel,
  cancelTo = '/customers',
  inDialog = false,
  onSavingChange,
  onDirtyChange,
}: {
  initial: Customer | null;
  onCancel?: () => void;
  cancelTo?: string;
  /** 등록 창 안: 머리의 닫기(X)가 취소를 대신하고 간격을 줄여 웹에서 스크롤 없이 보이게(멘토링 12/01). */
  inDialog?: boolean;
  /** 저장 중인지 창에 알린다 — 저장 중에는 창의 닫기(X·배경·Escape)를 막는다(#159 리뷰). */
  onSavingChange?: (saving: boolean) => void;
  /** 처음 값과 달라졌는지 창에 알린다 — 등록 창이 닫기 전에 물을지 정한다(12/22 리허설 F1). */
  onDirtyChange?: (dirty: boolean) => void;
}) {
  // 충돌 뒤 다시 불러온 최신 행. 입력(초안)은 그대로 두고, 다음 저장은 이 행의 version으로 보낸다(설계 05 D4).
  const [latest, setLatest] = useState<Customer | null>(null);
  const initial = latest ?? loaded;
  const api = useCustomerApi();
  const navigate = useNavigate();
  const formId = useId();
  const [name, setName] = useState(initial?.name ?? '');
  const [phone, setPhone] = useState(initial?.phone ? formatPhone(initial.phone) : '');
  // 등록 창에서만 쓴다 — 첫 기록(firstNote).
  const [memo, setMemo] = useState('');
  const [birthdate, setBirthdate] = useState(initial?.birthdate ?? '');
  // 016이 예전 거주지(address)를 neighborhood로 옮겼다 — 화면은 neighborhood만 읽고 쓴다(D10).
  const [neighborhood, setNeighborhood] = useState(initial?.neighborhood ?? '');
  // 같은 번호 고객(409 PHONE_IN_USE). 번호를 고치면 지운다.
  const [phoneTaken, setPhoneTaken] = useState<{ customerId: string | null; active: boolean | null } | null>(null);
  const [errors, setErrors] = useState<FieldError[]>([]);
  // 동명이인 후보는 어떤 입력으로 조회했는지와 묶어 둔다 — 그 입력 그대로일 때만 "다른 고객이에요, 저장"이 통한다(#32 리뷰).
  const [sameName, setSameName] = useState<{ candidates: Candidate[]; name: string; phone: string | null } | null>(null);
  // 경고가 뜨면 그 자리로 포커스를 옮긴다 — 창 아래에 숨어 저장이 안 된 줄 모르지 않게(카본 QA-04). 포커스가 스크롤도 해 준다.
  const showSameName = useCallback((el: HTMLDivElement | null) => el?.focus(), []);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    onSavingChange?.(saving);
  }, [saving, onSavingChange]);
  const dirty = name !== (initial?.name ?? '') || phone !== (initial?.phone ? formatPhone(initial.phone) : '') || memo !== ''
    || birthdate !== (initial?.birthdate ?? '') || neighborhood !== (initial?.neighborhood ?? '');
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  // 저장이 끝나 상세로 넘어가며 폼이 사라질 때도 "저장 중"을 풀어 둔다 — 안 그러면 다음에 연 창이 닫히지 않는다.
  useEffect(() => () => onSavingChange?.(false), [onSavingChange]);
  const [failed, setFailed] = useState<keyof typeof FAILED_TEXT | null>(null);
  const retryKey = useRetryKey();
  async function reloadLatest() {
    if (!loaded) return;
    try {
      const fresh = await api.get(loaded.id);
      if (!fresh) return setFailed('rejected');
      setLatest(fresh);
      setFailed(null);
    } catch {
      setFailed('conflict');
    }
  }
  const draft = { name, phone: phone.replace(/\D/g, '') || null, birthdate: birthdate || null, neighborhood: neighborhood || null };
  const changedFields = latest
    ? (Object.keys(FIELD_LABEL) as (keyof typeof FIELD_LABEL)[]).filter((f) => (latest[f] ?? null) !== (draft[f] ?? null))
    : [];
  const errorOf = (field: CustomerField) => errors.find((e) => e.field === field);
  const errorText = (field: CustomerField) => {
    const e = errorOf(field);
    return e && ERROR_TEXT[e.code];
  };

  async function submit(e: SyntheticEvent, confirmedSameName = false) {
    e.preventDefault();
    setFailed(null);
    const checked = validateNewCustomer({ name, phone, birthdate, neighborhood });
    if (!checked.ok) return setErrors(checked.errors);
    setErrors([]);
    setSaving(true);
    try {
      // 새 고객이거나 이름이 바뀔 때만 동명이인을 확인한다.
      const { name: checkedName, phone: checkedPhone } = checked.value;
      const confirmed = confirmedSameName && sameName?.name === checkedName && sameName.phone === checkedPhone;
      if (!confirmed && checkedName !== initial?.name) {
        const r = await api.checkSameName({ id: initial?.id, name: checkedName, phone: checkedPhone });
        if (r.needsReview) return setSameName({ candidates: r.candidates, name: checkedName, phone: checkedPhone });
      }
      const values = { name, phone, birthdate, neighborhood };
      const firstNote = initial ? undefined : memo;
      const idempotencyKey = retryKey.keyFor(JSON.stringify([initial?.id ?? null, initial?.version ?? null, values, firstNote ?? null]));
      const saved = initial
        ? await api.update(initial.id, values, { version: initial.version, idempotencyKey })
        : await api.create({ ...values, firstNote }, { idempotencyKey });
      retryKey.settle();
      navigate(`/customers/${saved.id}`, { replace: !!initial });
    } catch (err) {
      // 응답을 못 받았을 때만 키를 남긴다 — 같은 내용으로 다시 보내면 서버가 처음 결과를 돌려준다.
      if (!(err instanceof NetworkError)) retryKey.settle();
      if (err instanceof CustomerValidationError) setErrors(err.errors);
      else if (err instanceof CustomerPhoneInUseError) setPhoneTaken({ customerId: err.customerId, active: err.active });
      else if (err instanceof CustomerConflictError) setFailed('conflict');
      else setFailed(err instanceof NetworkError ? 'failed' : 'rejected');
    } finally {
      setSaving(false);
    }
  }

  // 번호 합치기(수정 화면만). 확인 창을 열 때 남는 고객을 읽어 이름·번호·version을 보인다.
  const [mergeTarget, setMergeTarget] = useState<Customer | null>(null);
  const [merging, setMerging] = useState(false);
  const [mergeFailed, setMergeFailed] = useState<string | null>(null);
  // 확인 창을 열기 전(남을 고객 읽기) 실패. 저장 실패 문구와 섞지 않고 링크 바로 아래에 보인다(#291 리뷰).
  const [mergeLoadFailed, setMergeLoadFailed] = useState(false);
  const mergeKey = useRetryKey();
  async function openMerge(customerId: string) {
    setMergeFailed(null);
    setMergeLoadFailed(false);
    try {
      const target = await api.get(customerId);
      if (!target) return setMergeLoadFailed(true);
      setMergeTarget(target);
    } catch {
      setMergeLoadFailed(true);
    }
  }
  async function merge() {
    if (!initial || !mergeTarget) return;
    setMerging(true);
    setMergeFailed(null);
    // 실제 API 고객은 늘 version이 있다. 메모리(가짜) 고객만 없을 수 있어 1로 둔다 — 메모리 merge는 version을 보지 않는다.
    const request = { fromCustomerId: initial.id, fromCustomerVersion: initial.version ?? 1, customerVersion: mergeTarget.version ?? 1 };
    try {
      await api.merge(mergeTarget.id, request, { idempotencyKey: mergeKey.keyFor(JSON.stringify([mergeTarget.id, request])) });
      mergeKey.settle();
      navigate(`/customers/${mergeTarget.id}`, { replace: true });
    } catch (err) {
      if (!(err instanceof NetworkError)) mergeKey.settle();
      setMergeFailed(err instanceof CustomerConflictError ? '그사이 고객 정보가 바뀌었어요. 화면을 새로 불러온 뒤 다시 시도해 주세요.'
        : err instanceof NetworkError ? '합친 결과를 확인하지 못했어요. 다시 시도해 주세요.' : '합치지 못했어요. 다시 시도해 주세요.');
    } finally {
      setMerging(false);
    }
  }

  /** 숨김 고객 번호였을 때: 그 고객을 복구하고 상세로 간다. 이미 활성이면(다른 기기) 그대로 간다. */
  async function restoreAndOpen(customerId: string) {
    setSaving(true);
    try {
      const target = await api.get(customerId);
      if (target && target.active === false) await api.setActive(customerId, true, { version: target.version });
      navigate(`/customers/${customerId}`);
    } catch {
      setFailed('rejected');
    } finally {
      setSaving(false);
    }
  }

  // 창 안(고객 등록): 칸은 스크롤되는 Body, 저장은 고정 Footer — 낮은 화면에서도 저장 버튼이 늘 보이게(멘토링 12/01, 지갑 창과 같은 틀).
  // 창 밖(수정 페이지): 지금처럼 폼 아래에 저장·취소.
  const fields = (<form id={formId} noValidate onSubmit={(e) => submit(e)} className={`flex flex-col ${inDialog ? 'gap-3' : 'gap-4'}`}>

      {/* 확인·저장 중에는 입력을 잠근다 — 조회한 값과 화면 값이 어긋나지 않게. */}
      <fieldset disabled={saving} className={`flex flex-col ${inDialog ? 'gap-3' : 'gap-4'}`}>
        <Field label="이름 (필수)" error={errorText('name')}>
          {(p) => (
            <input
              {...p}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setSameName(null);
              }}
              autoComplete="off"
              className={INPUT}
            />
          )}
        </Field>
        <Field
          label="전화번호"
          error={phoneTaken ? '이미 등록된 번호예요.' : errorText('phone')}
          extra={phoneTaken?.customerId && (
            <span className="flex flex-wrap gap-x-4 gap-y-1">
              {phoneTaken.active === false ? (
                <button type="button" className="text-sm font-semibold text-brand-text underline" onClick={() => restoreAndOpen(phoneTaken.customerId!)}>
                  복구하고 보기
                </button>
              ) : (
                <Link to={`/customers/${phoneTaken.customerId}`} className="text-sm font-semibold text-brand-text underline">
                  그 고객 보기
                </Link>
              )}
              {initial && (
                <button type="button" className="text-sm font-semibold text-brand-text underline" onClick={() => openMerge(phoneTaken.customerId!)}>
                  이 고객과 합치기
                </button>
              )}
              {mergeLoadFailed && <span role="alert" className="basis-full text-sm text-critical-text">합칠 고객을 불러오지 못했어요. 다시 시도해 주세요.</span>}
            </span>
          )}
        >
          {(p) => (
            <input
              {...p}
              value={phone}
              onChange={(e) => {
                setPhone(e.target.value);
                setSameName(null);
                setPhoneTaken(null);
              }}
              type="tel"
              inputMode="tel"
              autoComplete="off"
              placeholder="010-0000-0000"
              className={INPUT}
            />
          )}
        </Field>
        {/* ASSUMPTION(설계 메모 6단계): 생년월일은 달력으로 고르고 오늘(매장 날짜)까지만. 미래 날짜 금지는 명세에 없어 화면에서만 막는다. */}
        {/* 캘린더와 같은 SEED 달력(멘토링 12/01). 오늘(매장 날짜)까지만 고르고, 연·월은 달력 제목을 눌러 휠로 넘긴다. 비울 수 있다. */}
        <Field label="생년월일" error={errorText('birthdate')}>
          {(p) => (
            <DateField id={p.id} describedBy={p['aria-describedby']} name="생년월일" value={birthdate} onChange={setBirthdate}
              max={shopToday()} clearable plain placeholder="생년월일 고르기" />
          )}
        </Field>
        <Field label="거주지">
          {(p) => <input {...p} value={neighborhood} onChange={(e) => setNeighborhood(e.target.value)} autoComplete="off" placeholder="예: 동네 이름" className={INPUT} />}
        </Field>
        {/* 등록 때만 — 첫 기록으로 남는다(설계 D8). 수정 뒤의 기록은 고객 상세 "기록 사항"에서 쌓는다(F4). */}
        {!loaded && (
          <Field label="특이사항">
            {(p) => <textarea {...p} value={memo} onChange={(e) => setMemo(e.target.value)} rows={inDialog ? 2 : 3} className={`${INPUT} py-2`} />}
          </Field>
        )}
      </fieldset>

      {sameName && (
        // 설계서 §9.3: 같은 이름 고객 = warning(원장이 골라 줘야 한다).
        <Callout.Root ref={showSameName} tabIndex={-1} tone="warning" role="alert" className="outline-none">
          <Callout.Content>
            <Callout.Title>같은 이름의 고객이 있어요</Callout.Title>
            <Callout.Description>
              <ul className="list-disc pt-1 pl-5">
                {sameName.candidates.map((c) => (
                  <li key={c.customerId}>
                    <Link to={`/customers/${c.customerId}`} className="underline">
                      {c.name} {c.phone ? formatPhone(c.phone) : '(전화번호 없음)'}
                    </Link>{' '}
                    — {HINT_TEXT[c.hint]}
                  </li>
                ))}
              </ul>
            </Callout.Description>
            <div className="pt-2">
              <ActionButton type="button" variant="neutralWeak" size="small" disabled={saving} onClick={(e) => submit(e, true)}>
                다른 고객이에요, 저장
              </ActionButton>
            </div>
          </Callout.Content>
        </Callout.Root>
      )}
      {failed && (
        <p role="alert" className="text-sm text-critical-text">
          {FAILED_TEXT[failed]}
          {/* 충돌: 입력은 그대로 두고 최신 값을 다시 불러온다(설계 05 D4). 다음 저장은 최신 version으로 보낸다. */}
          {failed === 'conflict' && (
            <button type="button" className="ml-2 underline" onClick={reloadLatest}>
              다시 불러오기
            </button>
          )}
        </p>
      )}
      {latest && !failed && (
        <p role="status" className="text-sm text-ink-soft">
          최신 값을 불러왔어요. 입력은 그대로 두었으니 확인한 뒤 다시 저장해 주세요.
          {changedFields.map((f) => ` ${FIELD_LABEL[f]}: ${(f === 'phone' && latest.phone ? formatPhone(latest.phone) : latest[f]) || '(비어 있음)'}.`)}
        </p>
      )}

      {initial && mergeTarget && (
        <AlertDialog.Root open onOpenChange={(open) => { if (!open && !merging) setMergeTarget(null); }}>
          <AlertDialog.Backdrop />
          <AlertDialog.Positioner>
            <AlertDialog.Content>
              <AlertDialog.Header>
                <ConfirmTitle disabled={merging}>
                  {mergeTarget.name}{mergeTarget.phone && `(${formatPhone(mergeTarget.phone)})`} 고객과 합칠까요?
                </ConfirmTitle>
                <AlertDialog.Description>
                  {initial.name} 님의 예약·기록·지갑·문자를 {mergeTarget.name} 님에게 옮기고, {initial.name} 님은 숨겨요.
                  {mergeTarget.active === false && ` 숨겨 둔 ${mergeTarget.name} 님은 다시 보이게 돼요.`}
                  {' '}지금 고친 내용은 저장되지 않아요. 되돌릴 수 없어요.
                </AlertDialog.Description>
                {mergeFailed && <p role="alert" className="text-sm text-critical-text">{mergeFailed}</p>}
              </AlertDialog.Header>
              <AlertDialog.Footer className="gap-[5px]">
                <AlertDialog.Action asChild>
                  <ActionButton variant="neutralWeak" size="large" flexGrow={1} disabled={merging}>그만두기</ActionButton>
                </AlertDialog.Action>
                <ActionButton variant="neutralSolid" size="large" flexGrow={1} loading={merging} onClick={() => void merge()}>
                  합치기
                </ActionButton>
              </AlertDialog.Footer>
            </AlertDialog.Content>
          </AlertDialog.Positioner>
        </AlertDialog.Root>
      )}
    </form>
  );
  if (inDialog) {
    return (
      <>
        <ResponsiveDialog.Body>{fields}</ResponsiveDialog.Body>
        <ResponsiveDialog.Footer>
          <ActionButton type="submit" form={formId} variant="brandSolid" size="large" loading={saving} className="w-full">
            저장
          </ActionButton>
        </ResponsiveDialog.Footer>
      </>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      {fields}
      <div className="flex flex-col gap-2">
        <ActionButton type="submit" form={formId} variant="brandSolid" size="large" loading={saving} className="w-full">
          저장
        </ActionButton>
        {onCancel ? (
          <ActionButton type="button" variant="ghost" onClick={onCancel} className="w-full">
            취소
          </ActionButton>
        ) : (
          <ActionButton asChild variant="ghost" className="w-full">
            <Link to={cancelTo}>취소</Link>
          </ActionButton>
        )}
      </div>
    </div>
  );
}

const INPUT = 'min-h-11 w-full rounded-lg border border-control-line bg-surface px-3 text-base text-ink';

/** label을 칸 밖에 두고 htmlFor로 잇는다. 오류는 aria-describedby로(#65 리뷰와 같은 틀). */
function Field({
  label,
  error,
  extra,
  children,
}: {
  label: string;
  error?: string;
  /** 오류 아래에 붙는 버튼·링크(예: 같은 번호 → [그 고객 보기]). */
  extra?: ReactNode;
  children: (props: { id: string; 'aria-invalid'?: boolean; 'aria-describedby'?: string }) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1 text-sm">
      <label htmlFor={id} className="font-semibold text-ink">
        {label}
      </label>
      {children({ id, 'aria-invalid': error ? true : undefined, 'aria-describedby': error ? `${id}-error` : undefined })}
      {error && (
        <p id={`${id}-error`} className="text-critical-text">
          {error}
        </p>
      )}
      {extra}
    </div>
  );
}
