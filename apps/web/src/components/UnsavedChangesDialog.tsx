import { ActionButton, AlertDialog, Icon } from '@seed-design/react';
import { X } from 'lucide-react';
import { useCallback, useRef, type RefObject } from 'react';

export function UnsavedChangesDialog({ open, leaving, returnFocus, onKeep, onDiscard }: {
  open: boolean;
  leaving: boolean;
  returnFocus: RefObject<HTMLElement | null>;
  onKeep: () => void;
  onDiscard: () => void;
}) {
  const keeping = useRef(false);
  const attach = useCallback((element: HTMLDivElement | null) => {
    if (element || !keeping.current) return;
    keeping.current = false;
    // SEED의 닫기 애니메이션과 포커스 복원이 끝난 다음 마지막 입력으로 돌린다.
    requestAnimationFrame(() => requestAnimationFrame(() => returnFocus.current?.focus()));
  }, [returnFocus]);
  return (
    <AlertDialog.Root open={open} onOpenChange={(next) => {
      if (next) return;
      keeping.current = true;
      onKeep();
    }}>
      {/* 지갑 다이얼로그 안에서도 배경과 위치자를 같은 층에 놓아 뒤에 그린 버튼을 누를 수 있게 한다. */}
      <AlertDialog.Backdrop className="z-40" />
      <AlertDialog.Positioner className="z-40">
        <AlertDialog.Content ref={attach}>
          <AlertDialog.Header>
            <div className="flex items-start justify-between gap-2">
              <AlertDialog.Title>{leaving ? '입력한 내용이 저장되지 않았어요. 이동할까요?' : '입력한 내용이 저장되지 않았어요. 닫을까요?'}</AlertDialog.Title>
              <AlertDialog.Action asChild>
                <ActionButton type="button" variant="ghost" size="small" layout="iconOnly" className="min-h-11 min-w-11 shrink-0" aria-label="확인 창 닫기">
                  <Icon svg={<X />} />
                </ActionButton>
              </AlertDialog.Action>
            </div>
          </AlertDialog.Header>
          <AlertDialog.Footer className="gap-[5px]">
            <AlertDialog.Action asChild>
              <ActionButton type="button" variant="neutralWeak" size="large" flexGrow={1}>계속 입력</ActionButton>
            </AlertDialog.Action>
            <ActionButton type="button" variant="criticalSolid" size="large" flexGrow={1} onClick={onDiscard}>변경 버리기</ActionButton>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Positioner>
    </AlertDialog.Root>
  );
}
