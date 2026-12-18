import { Switch } from '@seed-design/react';
import { useEffect, useState } from 'react';
import { useSettingsApi } from '@/features/settings/api';
import { useSaveAction } from '@/features/settings/useSaveAction';

const until = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/**
 * 예약장 옮기는 중(정본 D-173). 켜진 동안 손으로 넣는 새 예약의 확정 문자 스위치가 꺼진 채 열린다. 켠 지 7일 뒤 서버가 꺼짐으로 본다.
 * 담당자 필수 스위치(StaffPage)처럼 누르면 바로 저장하고, 실패하면 원래대로 되돌린다.
 */
export function LedgerMoveSwitch() {
  const api = useSettingsApi();
  // undefined = 아직 못 읽음. 읽기 실패를 "꺼짐"으로 보이지 않는다.
  const [offAt, setOffAt] = useState<string | null | undefined>(undefined);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const save = useSaveAction(() => {});
  useEffect(() => {
    let alive = true;
    setLoadFailed(false);
    api.getAppointmentRules().then(
      (r) => alive && setOffAt(r.ledgerMoveUntil ?? null),
      () => alive && setLoadFailed(true),
    );
    return () => {
      alive = false;
    };
  }, [api, attempt]);

  async function change(next: boolean) {
    save.clear();
    const saved = await save.run((idempotencyKey) => api.saveAppointmentRules({ ledgerMove: next }, { idempotencyKey }));
    if (saved) setOffAt(saved.ledgerMoveUntil ?? null);
  }

  if (loadFailed) {
    return (
      <p role="alert" className="rounded-lg border border-line bg-neutral-weak px-4 py-3 text-sm text-ink">
        예약장 옮기는 중 설정을 불러오지 못했어요.{' '}
        <button type="button" className="underline" onClick={() => setAttempt((n) => n + 1)}>
          다시 불러오기
        </button>
      </p>
    );
  }
  if (offAt === undefined) return null;
  const on = offAt !== null;
  return (
    <section aria-label="예약장 옮기는 중" className="flex flex-col gap-1 rounded-lg border border-line bg-neutral-weak px-4 py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <span className="text-base font-semibold text-ink">예약장 옮기는 중</span>
          <span className="text-sm text-ink-soft">켜 두면 손으로 넣는 새 예약의 확정 문자가 꺼진 채 열려요. 사전 안내 문자는 그대로 나가요. 켠 지 7일이 지나면 저절로 꺼져요.</span>
        </div>
        <Switch.Root checked={on} disabled={save.saving} onCheckedChange={change} className="shrink-0">
          <Switch.HiddenInput aria-label="예약장 옮기는 중" />
          <Switch.Control>
            <Switch.Thumb />
          </Switch.Control>
        </Switch.Root>
      </div>
      {on && <p role="status" className="text-sm text-ink-soft">{until.format(new Date(offAt))}에 꺼져요.</p>}
      {save.problem && <p role="alert" className="text-sm text-critical-text">바꾸지 못했어요. 잠시 뒤 다시 해 주세요.</p>}
    </section>
  );
}
