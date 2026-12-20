// 지갑 쓰기 창(F3 · S4, 설계 13 §3·§4): [+ 내역 추가] 결제·차감, [+ 횟수권] 구매·발급.
// 값은 양수만 보내고 부호는 서버가 정한다. 같은 내용 재전송은 같은 Idempotency-Key(응답 유실 뒤 두 번 기록되지 않게, 절대 규칙 6).
// 저장 결과를 모르면(연결 끊김·5xx) 키를 그대로 두고, 서버가 거절하면 키를 비운다.
import type { DeductCancelWarning, Menu, WalletEntryPatch } from '@bv/contracts';
import { ActionButton, Icon, ResponsiveDialog, SegmentedControl, SegmentedControlItemHiddenInput, Select, Switch } from '@seed-design/react';
import { Check, ChevronDown, X } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { UnsavedChangesDialog } from '@/components/UnsavedChangesDialog';
import { useSettingsApi } from '@/features/settings/api';
import { toWalletProblem, useWalletApi } from '@/features/wallet/api';
import {
  editLabels, entryLine, formatValue, itemKey, LABEL_TEXT, type PassSummary, type WalletEntry, type WalletItem, type WalletSummary,
} from '@/features/wallet/model';
import type { RetryKey } from '@/lib/retryKey';
import { useEditorNavigation } from '@/lib/useEditorNavigation';
import { useIsPhone } from '@/lib/useLayout';

const FIELD = 'flex h-11 w-full items-center justify-between gap-2 rounded-lg border border-control-line bg-surface px-3 text-left text-base text-ink';
const MAX = 2_147_483_647;
/** "300,000" → 300000. 1 이상 정수가 아니면 null. */
const parseValue = (raw: string) => {
  const n = Number(raw.replace(/[^0-9]/gu, ''));
  return raw.trim() !== '' && Number.isInteger(n) && n >= 1 && n <= MAX ? n : null;
};
/** parseValue가 null일 때 안내. 상한(DB integer, 서버 MAX_VALUE와 같음)을 넘으면 하한과 따로 알린다(QA-06). */
// ASSUMPTION: 정본에 지갑 금액·횟수 상한 문구가 없어 실제 상한 숫자를 그대로 보인다.
const valueError = (raw: string, what = '') =>
  Number(raw.replace(/[^0-9]/gu, '')) > MAX ? `${what}${MAX.toLocaleString('ko-KR')} 이하로 적어 주세요.` : `${what}1 이상의 숫자로 적어 주세요.`;

/** 저장 한 번: 저장 중·문구·같은 키 재전송. 성공하면 true. */
/**
 * retryKey는 창 밖(WalletPanel)에서 받는다 — 결과를 모르는 채로 창을 닫았다 다시 열어 같은 내용을 보내도
 * 같은 키가 가야 서버가 두 번 기록하지 않는다(#126 리뷰). 결과를 모르면 요약도 다시 읽어 실제 잔액을 보인다.
 */
function useWalletSave(onReload: () => void, retryKey: RetryKey, target?: '횟수권을') {
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  // 서버가 "다시 읽어야 한다"고 거절했다(이미 취소·24시간 지남·없음·버전 충돌). 창의 값이 낡아 같은 요청은 계속 실패한다.
  const [stale, setStale] = useState(false);
  const run = async (request: unknown, send: (key: string) => Promise<unknown>) => {
    setSaving(true);
    setMessage(null);
    try {
      await send(retryKey.keyFor(JSON.stringify(request)));
      retryKey.settle();
      return true;
    } catch (err) {
      const problem = toWalletProblem(err, target);
      if (!problem.resultUnknown) retryKey.settle();
      if (problem.reload || problem.resultUnknown) onReload();
      if (problem.reload) setStale(true);
      setMessage(problem.message);
      return false;
    } finally {
      setSaving(false);
    }
  };
  return { saving, message, setMessage, run, stale };
}

export function RecordEntryDialog({ customerId, summary, initial, retryKey, onClose, onReload, onSaved }: {
  customerId: string; summary: WalletSummary; initial: WalletItem | null; retryKey: RetryKey; onClose: () => void; onReload: () => void; onSaved: (item: WalletItem) => void;
}) {
  const api = useWalletApi();
  const items: { item: WalletItem; text: string }[] = [
    { item: { unitType: 'amount' }, text: `선불금 (지금 ${formatValue('amount', summary.prepaidBalance)})` },
    ...summary.passes.map((p) => ({ item: { unitType: 'sessions', passId: p.id } as WalletItem, text: `${p.name} (지금 ${formatValue('sessions', p.remainingSessions)})` })),
  ];
  const [initialKey] = useState(() => (initial && items.some((i) => itemKey(i.item) === itemKey(initial)) ? itemKey(initial) : 'amount'));
  const [key, setKey] = useState(initialKey);
  const [label, setLabel] = useState<'payment' | 'deduct'>('payment');
  const [raw, setRaw] = useState('');
  const [memo, setMemo] = useState('');
  const save = useWalletSave(onReload, retryKey);
  const item = (items.find((i) => itemKey(i.item) === key) ?? items[0]!).item;
  const unit = item.unitType === 'amount' ? '원' : '회';

  async function submit(e: FormEvent) {
    e.preventDefault();
    const value = parseValue(raw);
    if (value === null) return save.setMessage(valueError(raw));
    const body = {
      customerId, unitType: item.unitType, ...(item.unitType === 'sessions' ? { passId: item.passId } : {}),
      label, value, memo: memo.trim() || null,
    };
    if (await save.run(body, (idempotencyKey) => api.record(body, { idempotencyKey }))) return () => onSaved(item);
  }

  return (
    <Dialog id="wallet-entry" title="내역 추가" submit="기록" saving={save.saving}
      dirty={key !== initialKey || label !== 'payment' || raw !== '' || memo !== ''} onClose={onClose} onSubmit={submit}>
      <Picker label="항목" value={key} options={items.map((i) => ({ value: itemKey(i.item), text: i.text }))} onChange={setKey} />
      <SegmentedControl.Root aria-label="종류" value={label} onValueChange={(v) => setLabel(v as 'payment' | 'deduct')}>
        <SegmentedControl.Indicator />
        <SegmentedControl.Item value="payment"><SegmentedControlItemHiddenInput />결제 (+)</SegmentedControl.Item>
        <SegmentedControl.Item value="deduct"><SegmentedControlItemHiddenInput />차감 (−)</SegmentedControl.Item>
      </SegmentedControl.Root>
      <Labeled text={item.unitType === 'amount' ? '금액' : '횟수'}>
        <span className={FIELD}>
          <input aria-label={item.unitType === 'amount' ? '금액' : '횟수'} inputMode="numeric" value={raw} onChange={(e) => setRaw(e.target.value.replace(/[^0-9,]/gu, ''))} className="w-full min-w-0 bg-transparent text-right outline-none" />
          <span className="shrink-0 text-ink-soft">{unit}</span>
        </span>
      </Labeled>
      <Labeled text="메모 (선택)">
        <input value={memo} onChange={(e) => setMemo(e.target.value)} placeholder={item.unitType === "amount" ? "예: 선불금 충전" : "예: 서비스 1회"} autoComplete="off" className={FIELD} />
      </Labeled>
      {save.message && <p role="alert" className="text-sm text-critical-text">{save.message}</p>}
    </Dialog>
  );
}

export function IssuePassDialog({ customerId, summary, retryKey, onClose, onReload, onSaved }: {
  customerId: string; summary: WalletSummary; retryKey: RetryKey; onClose: () => void; onReload: () => void; onSaved: () => void;
}) {
  const api = useWalletApi();
  const settings = useSettingsApi();
  const [menus, setMenus] = useState<Menu[] | null>(null);
  const [menuId, setMenuId] = useState('');
  const [name, setName] = useState('');
  const [raw, setRaw] = useState('');
  const hasPrimary = summary.passes.some((p) => p.isPrimary);
  const [initialPrimary] = useState(!hasPrimary);
  const [isPrimary, setPrimary] = useState(initialPrimary);
  const [menusFailed, setMenusFailed] = useState(false);
  const save = useWalletSave(onReload, retryKey);
  useEffect(() => {
    // 숨긴 메뉴는 빠진다(설정 기본 목록).
    settings.listMenus().then(setMenus, () => setMenusFailed(true));
  }, [settings]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const sessions = parseValue(raw);
    if (!menuId) return save.setMessage('메뉴를 골라 주세요.');
    if (!name.trim()) return save.setMessage('횟수권 이름을 적어 주세요.');
    if (sessions === null) return save.setMessage(valueError(raw, '횟수는 '));
    const body = { customerId, name: name.trim(), menuId, sessions, isPrimary };
    if (await save.run(body, (idempotencyKey) => api.issuePass(body, { idempotencyKey }))) return onSaved;
  }

  return (
    <Dialog id="wallet-pass" title="횟수권 추가" submit="추가" saving={save.saving}
      dirty={menuId !== '' || name !== '' || raw !== '' || isPrimary !== initialPrimary} onClose={onClose} onSubmit={submit}>
      <Picker label="메뉴" placeholder={menus ? '메뉴를 골라 주세요' : '불러오는 중…'} value={menuId}
        options={(menus ?? []).map((m) => ({ value: m.id, text: m.name }))} onChange={setMenuId} />
      <Labeled text="횟수권 이름">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="예: 윤곽관리 10회권" autoComplete="off" className={FIELD} />
      </Labeled>
      <Labeled text="횟수">
        <span className={FIELD}>
          <input aria-label="횟수" inputMode="numeric" value={raw} onChange={(e) => setRaw(e.target.value.replace(/[^0-9]/gu, ''))} className="w-full min-w-0 bg-transparent text-right outline-none" />
          <span className="shrink-0 text-ink-soft">회</span>
        </span>
      </Labeled>
      <Switch.Root checked={isPrimary} onCheckedChange={setPrimary} className="justify-between">
        <Switch.HiddenInput aria-label="대표 횟수권으로" />
        <Switch.Label>대표 횟수권으로</Switch.Label>
        <Switch.Control><Switch.Thumb /></Switch.Control>
      </Switch.Root>
      <p className="text-sm text-ink-soft">
        {isPrimary && hasPrimary ? '지금 대표 횟수권은 대표에서 빠져요. ' : ''}구매 금액은 선불금에서 빠지지 않아요.
      </p>
      {menusFailed && <p role="alert" className="text-sm text-critical-text">메뉴를 불러오지 못했어요. 창을 닫고 다시 열어 주세요.</p>}
      {save.message && <p role="alert" className="text-sm text-critical-text">{save.message}</p>}
    </Dialog>
  );
}

/** 완료 카드 차감취소 확인(설계 18). 금액은 원래 줄에서 정해지고 원장은 확인만 한다. 관리 완료는 그대로라는 것을 누르기 전에 알린다. */
export function CancelDeductDialog({ entry, title, retryKey, onClose, onReload, onSaved }: {
  entry: WalletEntry; title: string; retryKey: RetryKey; onClose: () => void; onReload: () => void;
  onSaved: (warnings: DeductCancelWarning[]) => void;
}) {
  const api = useWalletApi();
  const save = useWalletSave(onReload, retryKey);
  const back = formatValue(entry.unitType, -entry.signedDelta);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (save.stale) return;
    let warnings: DeductCancelWarning[] = [];
    const request = { id: entry.id, version: entry.version };
    const ok = await save.run(request, async (idempotencyKey) => {
      warnings = (await api.cancelDeduct(request, { idempotencyKey })).warnings;
    });
    if (ok) return () => onSaved(warnings);
  }

  return (
    <Dialog id="wallet-cancel" title="차감취소" submit="차감취소" saving={save.saving} dirty={false} onClose={onClose} onSubmit={submit}
      submitDisabled={save.stale}>
      <p className="text-base text-ink">
        이 차감을 취소할까요? {title}에 {back}{entry.unitType === 'amount' ? '이' : '가'} 돌아와요.
      </p>
      {/* 원거래 크기 그대로 되돌린다 — 그사이 손으로 맞춘 결제·차감을 자동으로 상계하지 않는다(설계 18 권장4). */}
      <p className="text-sm text-ink-soft">이 차감만 그대로 되돌려요. 따로 기록한 결제·차감은 바뀌지 않아요.</p>
      <p className="text-sm text-ink-soft">관리 완료와 방문 기록은 그대로예요. 필요하면 캘린더에서 바꿔 주세요. 손님에게는 문자를 보내지 않아요.</p>
      {save.message && <p role="alert" className="text-sm text-critical-text">{save.message}</p>}
    </Dialog>
  );
}

type PatchProps = {
  customerId: string; entry: WalletEntry; retryKey: RetryKey; onClose: () => void; onReload: () => void;
  onSaved: (warnings: DeductCancelWarning[]) => void;
};

/** 고치기·지움 공통 저장(D-138): 거래의 version을 함께 보내고, 서버가 준 경고를 저장 뒤 안내로 넘긴다. */
function usePatchEntry({ customerId, entry, retryKey, onReload, onSaved }: PatchProps) {
  const api = useWalletApi();
  const save = useWalletSave(onReload, retryKey);
  const send = async (patch: WalletEntryPatch) => {
    let warnings: DeductCancelWarning[] = [];
    const ok = await save.run({ id: entry.id, ...patch }, async (idempotencyKey) => {
      warnings = (await api.patchEntry(customerId, entry.id, patch, { idempotencyKey })).warnings;
    });
    return ok ? () => onSaved(warnings) : undefined;
  };
  return { save, send };
}

/** 거래 고치기(D-138): 금액(양수 크기, 부호는 그대로)·종류(같은 부호끼리)·메모. 단위와 항목은 못 바꾼다 — 지우고 새로 기록한다. */
export function EditEntryDialog(props: PatchProps) {
  const { entry } = props;
  const { save, send } = usePatchEntry(props);
  const size = Math.abs(entry.signedDelta);
  const [raw, setRaw] = useState(String(size));
  const [label, setLabel] = useState(entry.label);
  const [memo, setMemo] = useState(entry.memo ?? '');
  const labels = editLabels(entry);
  const value = parseValue(raw);
  const nextMemo = memo.trim() || null;
  // 바뀐 칸만 보낸다. 바뀐 게 없으면 저장을 막는다(서버도 버전을 올리지 않는다).
  const edit = {
    ...(value !== null && value !== size ? { value } : {}),
    ...(label !== entry.label ? { label: label as (typeof labels)[number] } : {}),
    ...(nextMemo !== entry.memo ? { memo: nextMemo } : {}),
  };
  const name = entry.unitType === 'amount' ? '금액' : '횟수';

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (value === null) return save.setMessage(valueError(raw));
    return send({ version: entry.version, ...edit });
  }

  return (
    <Dialog id="wallet-edit" title="거래 고치기" submit="저장" saving={save.saving} dirty={raw !== String(size) || 'label' in edit || 'memo' in edit}
      submitDisabled={save.stale || (value !== null && Object.keys(edit).length === 0)} onClose={props.onClose} onSubmit={submit}>
      <p className="text-sm text-ink-soft">{entryLine(entry)}</p>
      {labels.length > 1 ? (
        <SegmentedControl.Root aria-label="종류" value={label} onValueChange={(v) => setLabel(v as typeof label)}>
          <SegmentedControl.Indicator />
          {labels.map((l) => <SegmentedControl.Item key={l} value={l}><SegmentedControlItemHiddenInput />{LABEL_TEXT[l]}</SegmentedControl.Item>)}
        </SegmentedControl.Root>
      ) : (
        <p className="text-sm text-ink-soft">
          종류({LABEL_TEXT[entry.label]})는 바꿀 수 없어요. {entry.appointmentId ? '예약에 딸린 거래예요.' : '장부에서 옮긴 거래예요.'}
        </p>
      )}
      <Labeled text={name}>
        <span className={FIELD}>
          <span className="shrink-0 text-ink-soft">{entry.signedDelta < 0 ? '−' : '+'}</span>
          <input aria-label={name} inputMode="numeric" value={raw} onChange={(e) => setRaw(e.target.value.replace(/[^0-9,]/gu, ''))} className="w-full min-w-0 bg-transparent text-right outline-none" />
          <span className="shrink-0 text-ink-soft">{entry.unitType === 'amount' ? '원' : '회'}</span>
        </span>
      </Labeled>
      <Labeled text="메모 (선택)">
        <input value={memo} onChange={(e) => setMemo(e.target.value)} autoComplete="off" className={FIELD} />
      </Labeled>
      {save.message && <p role="alert" className="text-sm text-critical-text">{save.message}</p>}
    </Dialog>
  );
}

/** 거래 지움 확인(D-138): 행은 남기고 지움 표시만 한다. 원장 눈에는 내역에서 사라지고 잔액에서 빠진다. */
export function VoidEntryDialog({ title, ...props }: PatchProps & { title: string }) {
  const { save, send } = usePatchEntry(props);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!save.stale) return send({ version: props.entry.version, voided: true });
  }

  return (
    <Dialog id="wallet-void" title="거래 지우기" submit="지움" danger saving={save.saving} dirty={false} submitDisabled={save.stale} onClose={props.onClose} onSubmit={submit}>
      <p className="text-base text-ink">이 거래를 지울까요?</p>
      <p className="text-base text-ink">{entryLine(props.entry)}</p>
      <p className="text-sm text-ink-soft">내역에서 사라지고 {title} 잔액에서 빠져요. 지운 거래는 되살릴 수 없으니, 잘못 지웠으면 새로 기록해 주세요.</p>
      {save.message && <p role="alert" className="text-sm text-critical-text">{save.message}</p>}
    </Dialog>
  );
}

type PassProps = {
  customerId: string; pass: PassSummary; retryKey: RetryKey; onClose: () => void; onReload: () => void; onSaved: () => void;
};

/** 대표 횟수권 바꾸기·지우기 공통 저장: 횟수권의 version을 함께 보낸다. 다른 횟수권도 바뀌니 저장 뒤 요약을 다시 읽는다(onSaved). */
function usePatchPass({ customerId, pass, retryKey, onReload, onSaved }: PassProps) {
  const api = useWalletApi();
  const save = useWalletSave(onReload, retryKey, '횟수권을');
  const send = async (patch: { version: number; isPrimary: true } | { version: number; active: false }) => {
    const ok = await save.run({ id: pass.id, ...patch }, (idempotencyKey) => api.patchPass(customerId, pass.id, patch, { idempotencyKey }));
    return ok ? onSaved : undefined;
  };
  return { save, send };
}

/** 대표 횟수권 바꾸기(rev.3.1 §4.3.1): 고객당 대표는 하나. 완료 카드는 메뉴가 맞는 횟수권이 없을 때 대표 횟수권에서 차감한다(§5). */
export function PrimaryPassDialog(props: PassProps) {
  const { save, send } = usePatchPass(props);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!save.stale) return send({ version: props.pass.version, isPrimary: true });
  }

  return (
    <Dialog id="wallet-pass-primary" title="대표 횟수권 바꾸기" submit="대표로 정하기" saving={save.saving} dirty={false} submitDisabled={save.stale}
      onClose={props.onClose} onSubmit={submit}>
      <p className="text-base text-ink">이 횟수권을 대표로 정할까요?</p>
      <p className="text-base text-ink">{props.pass.name} · 남은 {formatValue('sessions', props.pass.remainingSessions)}</p>
      <p className="text-sm text-ink-soft">지금 대표 횟수권은 대표에서 빠져요. 완료 카드는 메뉴가 맞는 횟수권이 없으면 대표 횟수권에서 차감해요.</p>
      {save.message && <p role="alert" className="text-sm text-critical-text">{save.message}</p>}
    </Dialog>
  );
}

/**
 * 횟수권 지우기(rev.3.1 §4.3.2, ST-M6-28): 남은 거래가 없는 횟수권만. 서버는 행을 숨김으로 남긴다(지움 표시한 거래 이력 보존).
 * 거래가 남았으면(다 써서 0회여도) 서버가 막고, 이 창도 내역이 빈 횟수권에서만 연다.
 */
export function HidePassDialog(props: PassProps) {
  const { save, send } = usePatchPass(props);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!save.stale) return send({ version: props.pass.version, active: false });
  }

  return (
    <Dialog id="wallet-pass-hide" title="횟수권 지우기" submit="지우기" danger saving={save.saving} dirty={false} submitDisabled={save.stale}
      onClose={props.onClose} onSubmit={submit}>
      <p className="text-base text-ink">이 횟수권을 지울까요?</p>
      <p className="text-base text-ink">{props.pass.name}</p>
      <p className="text-sm text-ink-soft">
        지갑에서 사라지고 되살릴 수 없어요.{props.pass.isPrimary && ' 대표 횟수권이라, 남은 횟수권 중 먼저 추가한 것이 대표가 돼요.'}
      </p>
      {save.message && <p role="alert" className="text-sm text-critical-text">{save.message}</p>}
    </Dialog>
  );
}

/** 드롭다운 목록을 창 안에 그린다 — 창 밖(body)에 그리면 모달이 가려서 화면 읽기 프로그램이 항목을 못 읽는다. */
const DialogBox = createContext<RefObject<HTMLDivElement | null> | undefined>(undefined);

function Dialog({ id, title, submit, saving, dirty, submitDisabled = false, danger = false, onClose, onSubmit, children }: {
  id: string; title: string; submit: string; saving: boolean; dirty: boolean; submitDisabled?: boolean;
  /** 되돌릴 수 없는 동작(지움)의 확인 버튼 — "변경 버리기"와 같은 빨간 버튼. */
  danger?: boolean;
  onClose: () => void; onSubmit: (e: FormEvent) => Promise<void | (() => void)>; children: ReactNode;
}) {
  // 창 칸이 붙은 뒤에 목록을 만든다 — 붙기 전에 만들면 목록이 다시 body로 간다.
  const [box, setBox] = useState<RefObject<HTMLDivElement | null>>();
  const attach = useCallback((el: HTMLDivElement | null) => {
    if (el) setBox((b) => (b?.current === el ? b : { current: el }));
  }, []);
  const [asking, setAsking] = useState(false);
  const phone = useIsPhone();
  const { blocker, closingWithBack, finish } = useEditorNavigation({ open: true, dirty, busy: saving, phone, onBack: onClose });
  const blocked = !saving && blocker.state === 'blocked';
  const lastInput = useRef<HTMLElement | null>(null);
  const close = () => {
    if (saving) return;
    if (dirty) setAsking(true);
    else finish(onClose);
  };
  const keep = () => {
    if (blocker.state === 'blocked') blocker.reset();
    setAsking(false);
  };
  const discard = () => {
    if (blocker.state === 'blocked') blocker.proceed();
    else finish(onClose);
  };
  // 폰에서는 지갑이 탭 칸 안에 있어 창이 탭 칸에 갇힌다 — body에 그린다.
  return createPortal(
    <ResponsiveDialog.Root open onOpenChange={(open) => !open && close()}>
      <ResponsiveDialog.Positioner>
        <ResponsiveDialog.Backdrop />
        <ResponsiveDialog.Content ref={attach}>
          <ResponsiveDialog.Header>
            <div className="flex items-center justify-between gap-2">
              <ResponsiveDialog.Title>{title}</ResponsiveDialog.Title>
              <ActionButton type="button" variant="ghost" size="small" layout="iconOnly" className="min-h-11 min-w-11 shrink-0"
                aria-label="닫기" disabled={saving} onClick={close}>
                <Icon svg={<X />} />
              </ActionButton>
            </div>
          </ResponsiveDialog.Header>
          <form id={id} noValidate onSubmit={(event) => {
            void onSubmit(event).then((saved) => { if (saved) finish(saved); });
          }} onFocusCapture={(event) => { lastInput.current = event.target; }}>
            <ResponsiveDialog.Body>
              <fieldset disabled={saving} className="flex flex-col gap-4 pb-2"><DialogBox.Provider value={box}>{children}</DialogBox.Provider></fieldset>
            </ResponsiveDialog.Body>
          </form>
          <ResponsiveDialog.Footer>
            <ActionButton type="submit" form={id} variant={danger ? 'criticalSolid' : 'brandSolid'} size="large" loading={saving} disabled={submitDisabled} className="w-full">{submit}</ActionButton>
          </ResponsiveDialog.Footer>
          <UnsavedChangesDialog open={asking || blocked} leaving={blocked && !closingWithBack} returnFocus={lastInput} onKeep={keep} onDiscard={discard} />
        </ResponsiveDialog.Content>
      </ResponsiveDialog.Positioner>
    </ResponsiveDialog.Root>,
    document.body,
  );
}

function Labeled({ text, children }: { text: string; children: ReactNode }) {
  return <label className="flex flex-col gap-1 text-sm font-medium text-ink">{text}{children}</label>;
}

function Picker({ label, placeholder, value, options, onChange }: {
  label: string; placeholder?: string; value: string; options: { value: string; text: string }[]; onChange: (v: string) => void;
}) {
  const current = options.find((o) => o.value === value);
  const box = useContext(DialogBox);
  if (!box?.current) return null;
  return (
    <div className="flex flex-col gap-1 text-sm font-medium text-ink">
      <span>{label}</span>
      <Select.Root value={value ? [value] : []} onValueChange={(next) => next[0] && onChange(next[0])}>
        <Select.Trigger aria-label={label} className={FIELD}>
          {current ? <Select.Value>{current.text}</Select.Value> : <Select.Placeholder className="text-ink-soft">{placeholder}</Select.Placeholder>}
          <ChevronDown aria-hidden size={20} className="shrink-0 text-ink-soft" />
        </Select.Trigger>
        <Select.Positioner container={box}>
          {/* 메뉴·횟수권이 많으면 목록이 창 밖으로 잘린다 — 캘린더 시각 목록과 같게 280px에서 스크롤. */}
          <Select.Content className="max-h-[280px] overflow-y-auto">
            {options.map((o) => (
              <Select.Item key={o.value} value={o.value}>
                <Select.ItemLabel>{o.text}</Select.ItemLabel>
                <Select.ItemIndicator selected={<Check />} />
              </Select.Item>
            ))}
          </Select.Content>
        </Select.Positioner>
      </Select.Root>
    </div>
  );
}
