// 메뉴(W13, BEA-167): 이름·기본 관리 시간·기본 준비 시간·기본 가격(rev.3.1 §4.2). 추가·고치기·숨기기·다시 보이기.
// 메뉴는 지우지 않고 숨긴다 — 지난 예약이 가리킨다(계약 MenuPatch.active). 숨기기는 되돌릴 수 있어 다시 묻지 않는다(디자인 정책).
// 추가·고치기는 폰에서 아래 시트, 노트북에서 가운데 창(SEED ResponsiveDialog, 해나 11/21 결정).
import type { Menu } from '@bv/contracts';
import type { ResourceField } from '@bv/scheduling/shop-settings';
import { ActionButton, QuantityPicker, ResponsiveDialog } from '@seed-design/react';
import { useCallback, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import { EmptyState, ErrorState } from '@/components/states/DataState';
import { useSettingsApi, VersionConflictError } from '@/features/settings/api';
import { DURATION_RANGE, menuSummaryText, parsePriceText, PREP_RANGE, priceText, type MinutesRange } from '@/features/settings/menus';
import { PREP_HELP_TEXT, PRICE_ERROR_TEXT, PRICE_HELP_TEXT } from '@/features/settings/messages';
import { useSaveAction } from '@/features/settings/useSaveAction';
import { useLoad } from '@/lib/useLoad';
import { DialogHeader } from '@/components/DialogHeader';

/** 시트가 열린 상태: 새 메뉴 추가, 또는 이 메뉴 고치기. */
type Editing = { kind: 'new' } | { kind: 'edit'; id: string };

export function MenusPage() {
  const api = useSettingsApi();
  const load = useCallback(() => api.listMenus({ includeInactive: true }), [api]);
  const { state, reload } = useLoad(load);
  // 시트는 목록 바깥에 둔다 — 목록을 다시 불러와도 시트의 입력·재시도 키가 사라지지 않게(#59 리뷰와 같은 이유).
  const [editing, setEditing] = useState<Editing | null>(null);
  // 다른 곳에서 먼저 고쳐 다시 불러온 경우의 안내. 시트가 새 값으로 다시 만들어져도 남도록 여기 둔다.
  const [conflict, setConflict] = useState(false);
  const menus = state.status === 'ok' ? state.data : null;
  const target = editing?.kind === 'edit' ? menus?.find((m) => m.id === editing.id) : undefined;
  // 고치는 메뉴를 아직(다시) 불러오는 중이면 시트를 잠깐 닫아 둔다 — 빈 "추가" 시트로 바뀌지 않게.
  const sheetOpen = editing !== null && (editing.kind === 'new' || target !== undefined);
  // 시트를 열 때마다 새로 만든다(번호를 올림) — 바로 전에 추가·고치던 입력이 남지 않게(#61 리뷰 🔴).
  // 예외: 결과를 모르는 저장(응답 끊김)으로 닫은 시트를 같은 대상으로 다시 열면, 입력과 재시도 키를 그대로 둔다(#59 리뷰).
  const [session, setSession] = useState(0);
  const unknownResult = useRef<Editing | null>(null);
  const openSheet = (next: Editing) => {
    if (!sameEditing(unknownResult.current, next)) setSession((n) => n + 1);
    unknownResult.current = null;
    setConflict(false);
    setEditing(next);
  };
  const closeSheet = (resultUnknown: boolean) => {
    unknownResult.current = resultUnknown ? editing : null;
    setEditing(null);
  };

  return (
    <div className="flex flex-col gap-4 px-4 pt-6 md:max-w-lg">
      <Link to="/settings" className="text-sm text-ink-soft md:hidden">
        ‹ 설정
      </Link>
      {/* 디자인(W5·W13) 머리: 큰 제목 + 오른쪽 "+ 추가" */}
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-ink">메뉴</h1>
        {menus && (
          <ActionButton variant="brandSolid" size="small" onClick={() => openSheet({ kind: 'new' })} aria-label="메뉴 추가">
            + 추가
          </ActionButton>
        )}
      </div>
      {state.status === 'loading' && <p className="py-8 text-center text-sm text-ink-soft">불러오는 중…</p>}
      {state.status === 'error' && <ErrorState onRetry={reload} />}
      {menus && <MenuList menus={menus} reload={reload} onEdit={(id) => openSheet({ kind: 'edit', id })} />}
      <MenuSheet
        // 고치는 메뉴가 바뀌거나 다시 불러와 version이 바뀌면 입력을 새 값으로 다시 채운다(#60 리뷰 🟡1).
        key={`${target ? `${target.id}:${target.version}` : 'new'}:${session}`}
        open={sheetOpen}
        target={target}
        conflict={conflict}
        onConflict={() => setConflict(true)}
        onClose={closeSheet}
        reload={reload}
      />
    </div>
  );
}

const sameEditing = (a: Editing | null, b: Editing) =>
  a !== null && a.kind === b.kind && (a.kind === 'new' || (b.kind === 'edit' && a.id === b.id));

function MenuList({ menus, reload, onEdit }: { menus: Menu[]; reload: () => void; onEdit: (id: string) => void }) {
  const api = useSettingsApi();
  const show = useSaveAction(reload);
  const [showing, setShowing] = useState('');
  const active = menus.filter((m) => m.active);
  const hidden = menus.filter((m) => !m.active);

  async function showAgain(m: Menu) {
    show.clear(); // 다른 메뉴일 수 있다 — 새 키로.
    setShowing(m.name);
    const done = await show.run((idempotencyKey) => api.updateMenu(m.id, { version: m.version, active: true }, { idempotencyKey }));
    if (done) reload();
  }

  return (
    <div className="flex flex-col gap-5">
      {show.problem && 'message' in show.problem && (
        <p role="alert" className="text-sm text-critical-text">
          {showing}: {show.problem.message}
        </p>
      )}

      {active.length === 0 ? (
        <EmptyState title="등록한 메뉴가 없어요" description="예약할 때 고를 메뉴를 추가해 주세요." />
      ) : (
        <ul aria-label="메뉴 목록" className="flex flex-col divide-y divide-line">
          {active.map((m) => (
            <li key={m.id}>
              <button type="button" onClick={() => onEdit(m.id)} className="flex min-h-14 w-full items-center justify-between gap-3 py-2 text-left">
                <span className="flex flex-col">
                  <span className="text-base text-ink">{m.name}</span>
                  <span className="text-sm text-ink-soft">{menuSummaryText(m)}</span>
                </span>
                <span aria-hidden className="text-ink-soft">
                  ›
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {hidden.length > 0 && (
        <details className="text-ink">
          <summary className="cursor-pointer py-2 text-sm text-ink-soft">숨긴 메뉴 {hidden.length}개</summary>
          <ul aria-label="숨긴 메뉴" className="flex flex-col divide-y divide-line">
            {hidden.map((m) => (
              <li key={m.id} className="flex min-h-12 items-center justify-between gap-3 py-2">
                <span className="flex flex-col">
                  <span className="text-base text-ink-soft">{m.name}</span>
                  <span className="text-sm text-ink-soft">{menuSummaryText(m)}</span>
                </span>
                <ActionButton variant="ghost" size="small" disabled={show.saving} onClick={() => showAgain(m)} aria-label={`${m.name} 다시 보이기`}>
                  다시 보이기
                </ActionButton>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

export const MENU_CONFLICT_TEXT = '다른 곳에서 먼저 고쳤어요. 새 내용을 불러왔으니 확인하고 다시 저장해 주세요.';

function MenuSheet({
  open,
  target,
  conflict,
  onConflict,
  onClose,
  reload,
}: {
  open: boolean;
  target: Menu | undefined;
  conflict: boolean;
  onConflict: () => void;
  /** resultUnknown: 결과를 모르는 저장(응답 끊김) 뒤에 닫았는가. */
  onClose: (resultUnknown: boolean) => void;
  reload: () => void;
}) {
  const api = useSettingsApi();
  const save = useSaveAction(reload);
  const [name, setName] = useState(target?.name ?? '');
  const [duration, setDuration] = useState<number | null>(target?.defaultDurationMin ?? null);
  const [prep, setPrep] = useState<number | null>(target?.defaultPrepMin ?? null);
  // 가격은 쓰는 그대로 글로 들고 있다가 저장할 때 숫자로 바꾼다 — 쉼표를 넣어 써도 되게.
  const [price, setPrice] = useState(priceText(target?.defaultPrice ?? 0));
  const [priceInvalid, setPriceInvalid] = useState(false);
  const fieldError = (f: ResourceField) => (save.problem?.kind === 'fields' ? save.problem.fields[f] : undefined);
  // 충돌 안내는 위(MENU_CONFLICT_TEXT)에서 따로 보인다.
  const message = save.problem && 'message' in save.problem && save.problem.kind !== 'conflict' ? save.problem.message : undefined;

  const edit =
    <T,>(set: (v: T) => void) =>
    (v: T) => {
      set(v);
      save.clear();
    };

  async function finish(write: (key: string) => Promise<Menu>) {
    const done = await save.run(async (key) => {
      try {
        return await write(key);
      } catch (err) {
        if (err instanceof VersionConflictError) onConflict();
        throw err;
      }
    });
    if (done) {
      onClose(false);
      reload();
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    const defaultPrice = parsePriceText(price);
    // 음수·소수·글자는 보내지 않고 칸 아래에 이유를 단다(서버도 INVALID_PRICE로 거부한다).
    if (defaultPrice === null) {
      setPriceInvalid(true);
      return;
    }
    const fields = { name, defaultDurationMin: duration, defaultPrepMin: prep, defaultPrice };
    void finish((idempotencyKey) =>
      target ? api.updateMenu(target.id, { ...fields, version: target.version }, { idempotencyKey }) : api.addMenu(fields, { idempotencyKey }),
    );
  }

  function hide() {
    if (!target) return;
    save.clear(); // 저장과 다른 일 — 새 키로.
    void finish((idempotencyKey) => api.updateMenu(target.id, { version: target.version, active: false }, { idempotencyKey }));
  }

  // 결과를 모르는 저장(응답 끊김)은 닫아도 입력과 키를 그대로 두고 목록을 다시 읽는다(#59 리뷰와 같은 이유).
  function close(next: boolean) {
    // 저장 중에는 닫지 않는다 — 응답 전에 닫으면 결과를 모른 채 입력·키가 초기화돼 같은 메뉴가 두 번 생길 수 있다(#61 옵마 리뷰).
    if (next || save.saving) return;
    const unknown = save.problem?.kind === 'failed';
    onClose(unknown);
    if (unknown) reload();
  }

  const title = target ? '메뉴 고치기' : '메뉴 추가';
  return (
    <ResponsiveDialog.Root open={open} onOpenChange={close}>
      <ResponsiveDialog.Positioner>
        <ResponsiveDialog.Backdrop />
        <ResponsiveDialog.Content>
          <DialogHeader title={title} onClose={() => close(false)} disabled={save.saving} />
          <form id="menu-form" noValidate onSubmit={submit}>
            <ResponsiveDialog.Body>
              <fieldset disabled={save.saving} className="flex flex-col gap-4 pb-2">
                {conflict && (
                  <p role="alert" className="text-sm text-critical-text">
                    {MENU_CONFLICT_TEXT}
                  </p>
                )}
                <FieldBox label="이름" error={fieldError('name')}>
                  <input value={name} onChange={(e) => edit(setName)(e.target.value)} placeholder="예: 수분 관리" autoComplete="off" className={INPUT} />
                </FieldBox>
                <MinutesField label="관리 시간" value={duration} range={DURATION_RANGE} error={fieldError('defaultDurationMin')} onChange={edit(setDuration)} />
                <MinutesField label="준비 시간" value={prep} range={PREP_RANGE} help={PREP_HELP_TEXT} error={fieldError('defaultPrepMin')} onChange={edit(setPrep)} />
                <p className="text-sm text-ink-soft">정하지 않으면 예약할 때 직접 정해요.</p>
                <FieldBox label="기본 가격" help={PRICE_HELP_TEXT} error={priceInvalid ? PRICE_ERROR_TEXT : fieldError('defaultPrice')}>
                  <span className="flex items-center gap-2">
                    <input
                      type="text"
                      inputMode="numeric"
                      value={price}
                      onChange={(e) => {
                        setPriceInvalid(false);
                        edit(setPrice)(e.target.value);
                      }}
                      // 칸을 벗어나면 쉼표를 붙여 보인다(예 80000 → 80,000). 잘못된 글은 그대로 두어 고칠 수 있게.
                      onBlur={() => {
                        const won = parsePriceText(price);
                        if (won !== null) setPrice(priceText(won));
                      }}
                      placeholder="예: 80,000"
                      autoComplete="off"
                      className={INPUT}
                    />
                    <span className="shrink-0 text-base font-normal text-ink">원</span>
                  </span>
                </FieldBox>
                {message && (
                  <p role="alert" className="text-sm text-critical-text">
                    {message}
                  </p>
                )}
              </fieldset>
            </ResponsiveDialog.Body>
          </form>
          <ResponsiveDialog.Footer>
            <div className="flex w-full flex-col gap-2">
              <ActionButton type="submit" form="menu-form" variant="brandSolid" size="large" loading={save.saving} className="w-full">
                저장
              </ActionButton>
              {target && (
                <ActionButton variant="ghost" disabled={save.saving} onClick={hide} className="w-full">
                  메뉴 숨기기
                </ActionButton>
              )}
            </div>
          </ResponsiveDialog.Footer>
        </ResponsiveDialog.Content>
      </ResponsiveDialog.Positioner>
    </ResponsiveDialog.Root>
  );
}

/**
 * 관리·준비 시간(분). 디자인 부품표(§9.2): SEED QuantityPicker. 비울 수 있어서(명세 S3) "정하지 않음 · 정하기"와 "비우기"를 둔다.
 * ASSUMPTION: 간격·범위(MinutesRange)는 명세에 없어 화면이 정한다 — 범위 밖 값이 저장돼 있으면 그대로 보이고 버튼만 막힌다.
 * 숫자 칸은 직접 고칠 수 있다 — 서버(validateMenu)가 받는 정수 분(예 7분)을 버튼 간격과 상관없이 넣을 수 있게(#78 리뷰).
 */
function MinutesField({
  label,
  value,
  range,
  help,
  error,
  onChange,
}: {
  label: string;
  value: number | null;
  range: MinutesRange;
  help?: string;
  error?: string;
  onChange: (v: number | null) => void;
}) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={id} className="flex flex-col gap-1 text-sm">
      <span id={id} className="font-medium text-ink">
        {label}
      </span>
      {value === null ? (
        <div className="flex min-h-11 items-center gap-2">
          <span className="text-base text-ink-soft">정하지 않음</span>
          <ActionButton type="button" variant="neutralWeak" size="small" onClick={() => onChange(range.start)} aria-label={`${label} 정하기`}>
            정하기
          </ActionButton>
        </div>
      ) : (
        <div className="flex min-h-11 items-center gap-2">
          <QuantityPicker.Root value={value} min={Math.min(range.min, value)} max={Math.max(range.max, value)} step={range.step} onValueChange={onChange}>
            <QuantityPicker.DecrementButton aria-label={`${label} ${range.step}분 줄이기`} icon={<MinusIcon />} />
            <MinutesInput label={`${label} 분`} value={value} onChange={onChange} />
            <QuantityPicker.IncrementButton aria-label={`${label} ${range.step}분 늘리기`} icon={<PlusIcon />} />
            <QuantityPicker.HiddenInput />
          </QuantityPicker.Root>
          <span className="text-base text-ink">분</span>
          <ActionButton type="button" variant="ghost" size="small" onClick={() => onChange(null)} aria-label={`${label} 비우기`}>
            비우기
          </ActionButton>
        </div>
      )}
      {error && <span className="text-critical-text">{error}</span>}
      {help && <span className="text-ink-soft">{help}</span>}
    </div>
  );
}

/** 분 숫자 칸. 고치는 중에는 빈칸도 허용하고, 정수가 되면 바로 반영한다. 칸을 벗어나면 현재 값으로 되돌린다. */
function MinutesInput({ label, value, onChange }: { label: string; value: number; onChange: (v: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input
      type="text"
      inputMode="numeric"
      aria-label={label}
      value={draft ?? String(value)}
      onChange={(e) => {
        const text = e.target.value.replace(/[^0-9]/gu, '');
        setDraft(text);
        // 너무 큰 입력도 기존 분 검증에서 거부되게 한다. Infinity를 JSON으로 보내면 null이 된다.
        if (text !== '') onChange(Math.min(Number(text), Number.MAX_SAFE_INTEGER));
      }}
      onBlur={() => setDraft(null)}
      className="w-12 rounded-md border border-line bg-transparent py-1 text-center text-base text-ink"
    />
  );
}

/** QuantityPicker 버튼 그림. 외부 아이콘 패키지 없이 선 두 개(설계서 §9.1 "쓰는 표시 +, −"). */
const MinusIcon = (props: React.SVGProps<SVGSVGElement>) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" {...props}>
    <path d="M5 12h14" />
  </svg>
);
const PlusIcon = (props: React.SVGProps<SVGSVGElement>) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" {...props}>
    <path d="M5 12h14M12 5v14" />
  </svg>
);

const INPUT = 'min-h-10 w-full rounded-md border border-control-line bg-surface px-3 text-base text-ink';

function FieldBox({ label, help, error, children }: { label: string; help?: string; error?: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1 text-sm font-medium text-ink">
      {label}
      {children}
      {error && <span className="font-normal text-critical-text">{error}</span>}
      {help && <span className="font-normal text-ink-soft">{help}</span>}
    </label>
  );
}
