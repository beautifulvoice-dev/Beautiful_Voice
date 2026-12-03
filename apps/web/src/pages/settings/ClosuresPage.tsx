// 휴무·휴가(W13, BEA-166): 날짜 휴무(공휴일·휴가)를 추가·지우기. 고치기는 없다(계약: 추가·삭제만).
// 매주 쉬는 요일은 영업시간 화면의 "정기 휴무" 스위치가 정한다(W13 디자인 11/20) — 여기에는 날짜 휴무만 있다.
// 추가는 폰에서 아래 시트, 노트북에서 가운데 창(SEED ResponsiveDialog, 해나 11/21 결정).
// 지우기는 한 번 더 묻지 않는다 — 기록은 서버에 남고(removed), 같은 휴무를 다시 넣으면 된다(디자인 정책: 되돌릴 수 없는 일만 묻는다).
import type { Closure } from '@bv/contracts';
import { ActionButton, Badge, ResponsiveDialog, SegmentedControl, SegmentedControlItemHiddenInput } from '@seed-design/react';
import { useCallback, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import { EmptyState, ErrorState } from '@/components/states/DataState';
import { shopToday } from '@/features/customers/model';
import { useSettingsApi } from '@/features/settings/api';
import { groupClosures, KIND_TEXT, noLocalChanges, toClosureInput, withLocalChanges, type ClosureDraft, type LocalChanges } from '@/features/settings/closures';
import { closureText } from '@/features/settings/messages';
import { useSaveAction } from '@/features/settings/useSaveAction';
import { useLoad } from '@/lib/useLoad';
import { DialogHeader } from '@/components/DialogHeader';
import { DateField } from '@/components/DateTimeFields';

export const WEEKLY_MOVED_TEXT = '매주 쉬는 요일은 영업시간에서 정기 휴무로 정해요.';

export function ClosuresPage() {
  const api = useSettingsApi();
  const load = useCallback(() => api.listClosures(), [api]);
  const { state, reload } = useLoad(load);
  // 시트와 "방금 바뀐 것"은 목록 바깥에 둔다 — 목록을 다시 불러와도 시트의 입력·재시도 키가 사라지지 않게(#59 리뷰).
  const [adding, setAdding] = useState(false);
  const [local, setLocal] = useState<LocalChanges>(() => noLocalChanges([]));
  const closures = state.status === 'ok' ? state.data : null;
  const mine = closures && local.base === closures ? local : noLocalChanges(closures ?? []);
  // 매주 휴무는 영업시간 화면 몫이라 여기서는 날짜 휴무만 보인다.
  const shown = closures ? withLocalChanges(closures, mine).filter((c) => c.kind !== 'weekly') : [];

  return (
    <div className="flex flex-col gap-4 px-4 pt-6 md:max-w-lg">
      <Link to="/settings" className="text-sm text-ink-soft md:hidden">
        ‹ 설정
      </Link>
      {/* 디자인(W5·W13) 머리: 큰 제목 + 오른쪽 "+ 추가" */}
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-ink">휴무·휴가</h1>
        {closures && (
          <ActionButton variant="brandSolid" size="small" onClick={() => setAdding(true)} aria-label="휴무 추가">
            + 추가
          </ActionButton>
        )}
      </div>
      {state.status === 'loading' && <p className="py-8 text-center text-sm text-ink-soft">불러오는 중…</p>}
      {state.status === 'error' && <ErrorState onRetry={reload} />}
      {closures && (
        <ClosureList
          closures={shown}
          reload={reload}
         
          onRemoved={(id) => setLocal({ ...mine, removed: [...mine.removed, id] })}
        />
      )}
      <AddClosureSheet
        open={adding}
        onOpenChange={setAdding}
        reload={reload}
        onAdded={(created) => setLocal({ ...mine, added: [...mine.added, created] })}
      />
    </div>
  );
}

function ClosureList({
  closures,
  reload,
  onRemoved,
}: {
  closures: Closure[];
  reload: () => void;
  onRemoved: (id: string) => void;
}) {
  const api = useSettingsApi();
  const remove = useSaveAction(reload);
  const { upcoming, past } = groupClosures(closures, shopToday());

  const lastTarget = useRef<string | null>(null);
  async function removeOne(id: string) {
    // 연결이 끊긴 지우기를 다시 누를 때만 같은 키를 쓴다. 다른 항목이면 새 키(같은 키면 서버가 앞 항목 결과를 돌려준다).
    if (lastTarget.current !== id) remove.clear();
    lastTarget.current = id;
    const done = await remove.run(async (idempotencyKey) => {
      await api.removeClosure(id, { idempotencyKey });
      return true;
    });
    if (done) {
      onRemoved(id);
      reload();
    }
  }

  const row = (c: Closure) => <ClosureRow key={c.id} closure={c} disabled={remove.saving} onRemove={() => removeOne(c.id)} />;

  return (
    <div className="flex flex-col gap-5">
      {remove.problem && 'message' in remove.problem && (
        <p role="alert" className="text-sm text-critical-text">
          {remove.problem.message}
        </p>
      )}

      {closures.length === 0 && <EmptyState title="등록한 휴무가 없어요" description="공휴일이나 휴가를 추가해 주세요." />}
      {upcoming.length > 0 && <Section title="다가오는 휴무">{upcoming.map(row)}</Section>}
      {past.length > 0 && (
        <details className="text-ink">
          <summary className="cursor-pointer py-2 text-sm text-ink-soft">지난 휴무 {past.length}개</summary>
          <ul className="flex flex-col divide-y divide-line">{past.map(row)}</ul>
        </details>
      )}
      <Link to="/settings/hours" className="text-sm text-ink-soft underline">
        {WEEKLY_MOVED_TEXT}
      </Link>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col">
      <h2 className="text-sm font-semibold text-ink-soft">{title}</h2>
      <ul aria-label={title} className="flex flex-col divide-y divide-line">
        {children}
      </ul>
    </section>
  );
}

function ClosureRow({ closure, disabled, onRemove }: { closure: Closure; disabled: boolean; onRemove: () => void }) {
  const text = closureText(closure);
  return (
    <li className="flex min-h-12 items-center justify-between gap-3 py-2">
      <span className="flex flex-col">
        <span className="text-base text-ink">{text}</span>
        {/* 디자인(W13 "공휴일·휴가 배지"): SEED Badge, 톤은 지나가는 날 표시라 neutral(설계서 §9.3) */}
        {closure.kind !== 'weekly' && (
          <Badge.Root tone="neutral" variant="weak" size="large" className="w-fit">
            <Badge.Label className="text-sm">{KIND_TEXT[closure.kind]}</Badge.Label>
          </Badge.Root>
        )}
      </span>
      <ActionButton variant="ghost" size="small" disabled={disabled} onClick={onRemove} aria-label={`${text} 지우기`}>
        지우기
      </ActionButton>
    </li>
  );
}

const emptyDraft = (): ClosureDraft => ({ kind: 'vacation', startDate: '', endDate: '', note: '' });

function AddClosureSheet({
  open,
  onOpenChange,
  reload,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  reload: () => void;
  onAdded: (created: Closure) => void;
}) {
  const api = useSettingsApi();
  const save = useSaveAction(reload);
  const [draft, setDraft] = useState<ClosureDraft>(emptyDraft);

  function change(patch: Partial<ClosureDraft>) {
    setDraft((d) => ({ ...d, ...patch }));
    save.clear();
  }

  function close(next: boolean) {
    // 저장 중에는 닫지 않는다 — 응답 전에 닫으면 결과를 모른 채 입력·키가 초기화돼 같은 휴무가 두 번 생길 수 있다(#59 옵마 리뷰).
    if (!next && save.saving) return;
    onOpenChange(next);
    if (next) return;
    if (save.problem?.kind === 'failed') {
      // 결과를 모르는 추가(응답이 끊김): 서버에는 저장됐을 수 있다(#59 리뷰).
      // 입력과 키를 그대로 두고 목록을 다시 읽는다 — 저장됐으면 목록에 보이고, 같은 입력으로 다시 누르면 같은 키라 두 줄이 되지 않는다.
      reload();
      return;
    }
    setDraft(emptyDraft());
    save.clear();
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    const created = await save.run((idempotencyKey) => api.addClosure(toClosureInput(draft), { idempotencyKey }));
    if (created !== undefined) {
      onAdded(created);
      close(false);
      reload();
    }
  }

  return (
    <ResponsiveDialog.Root open={open} onOpenChange={close}>
      <ResponsiveDialog.Positioner>
        <ResponsiveDialog.Backdrop />
        <ResponsiveDialog.Content>
          <DialogHeader title="휴무 추가" onClose={() => close(false)} disabled={save.saving} />
          <form id="add-closure" noValidate onSubmit={submit}>
            <ResponsiveDialog.Body>
              <fieldset disabled={save.saving} className="flex flex-col gap-4 pb-2">
                <SegmentedControl.Root aria-label="휴무 종류" value={draft.kind} onValueChange={(v) => change({ kind: v as ClosureDraft['kind'] })}>
                  <SegmentedControl.Indicator />
                  {(['holiday', 'vacation'] as const).map((k) => (
                    <SegmentedControl.Item key={k} value={k}>
                      <SegmentedControlItemHiddenInput />
                      {KIND_TEXT[k]}
                    </SegmentedControl.Item>
                  ))}
                </SegmentedControl.Root>

                <div className="grid grid-cols-2 gap-3">
                  {/* 캘린더와 같은 SEED 달력(멘토링 12/01). 끝나는 날은 시작일부터 고를 수 있고, 비우면 하루만. */}
                  <DateBox label="시작일" htmlFor="closure-start">
                    <DateField id="closure-start" name="시작일" value={draft.startDate} onChange={(startDate) => change({ startDate })} plain />
                  </DateBox>
                  <DateBox label="끝나는 날" help="비우면 하루만" htmlFor="closure-end">
                    <DateField id="closure-end" name="끝나는 날" value={draft.endDate} min={draft.startDate || undefined}
                      onChange={(endDate) => change({ endDate })} clearable plain placeholder="하루만" />
                  </DateBox>
                </div>
                <FieldBox label="메모 (선택)">
                  <input value={draft.note} onChange={(e) => change({ note: e.target.value })} placeholder="예: 연말 휴가" autoComplete="off" className={INPUT} />
                </FieldBox>

                {save.problem && 'message' in save.problem && (
                  <p role="alert" className="text-sm text-critical-text">
                    {save.problem.message}
                  </p>
                )}
              </fieldset>
            </ResponsiveDialog.Body>
          </form>
          <ResponsiveDialog.Footer>
            <ActionButton type="submit" form="add-closure" variant="brandSolid" size="large" loading={save.saving} className="w-full">
              추가
            </ActionButton>
          </ResponsiveDialog.Footer>
        </ResponsiveDialog.Content>
      </ResponsiveDialog.Positioner>
    </ResponsiveDialog.Root>
  );
}

const INPUT = 'min-h-10 w-full rounded-md border border-control-line bg-surface px-3 text-base text-ink';

/** 날짜 칸 묶음 — 달력 버튼을 label로 감싸면 글자 어디를 눌러도 달력이 열려서, 이름표만 htmlFor로 잇는다. */
function DateBox({ label, help, htmlFor, children }: { label: string; help?: string; htmlFor: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 text-sm font-medium text-ink">
      <label htmlFor={htmlFor}>{label}</label>
      {children}
      {help && <span className="font-normal text-ink-soft">{help}</span>}
    </div>
  );
}

function FieldBox({ label, help, children }: { label: string; help?: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1 text-sm font-medium text-ink">
      {label}
      {children}
      {help && <span className="font-normal text-ink-soft">{help}</span>}
    </label>
  );
}
