// 확인 창(AlertDialog) 제목 + 오른쪽 닫기(X). 캘린더 확인 창에서 쓰던 것을 공용으로 옮겼다(멘토링 12/01 "웬만하면 모든 창에 X").
// X는 AlertDialog.Action이라 "그만두기"와 같은 길로 닫힌다 — 저장 중 닫기를 막는 창은 그 규칙(onOpenChange)이 그대로 적용된다.
import { ActionButton, AlertDialog, Icon } from '@seed-design/react';
import { X } from 'lucide-react';
import type { ReactNode } from 'react';

export function ConfirmTitle({ children, disabled }: { children: ReactNode; disabled?: boolean }) {
  return (
    // X는 제목 윗줄 오른쪽 — 제목이 X와 폭을 나누지 않고 한 줄을 다 쓴다("고객 4명을 가져올까요?"가 두 줄로 꺾이지 않게, 해나 12/03).
    <div className="flex flex-col">
      <div className="-mt-2 -mr-2 flex justify-end">
        <AlertDialog.Action asChild>
          <ActionButton variant="ghost" size="small" layout="iconOnly" className="min-h-11 min-w-11 shrink-0" aria-label="확인 창 닫기" disabled={disabled}>
            <Icon svg={<X />} />
          </ActionButton>
        </AlertDialog.Action>
      </div>
      <AlertDialog.Title className="min-w-0 break-keep [overflow-wrap:anywhere]">{children}</AlertDialog.Title>
    </div>
  );
}
