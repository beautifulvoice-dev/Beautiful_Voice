// 창(ResponsiveDialog) 머리: 제목 + 오른쪽 닫기(X). 멘토링 12/01 지적 "모달에 X가 없다" — 지갑 창과 같은 모양으로 모든 입력 창에 쓴다.
// 저장 중에는 닫기를 끈다(응답 전에 닫으면 결과를 모른 채 입력이 사라짐 — 각 화면의 close가 같은 규칙).
import { ActionButton, Icon, ResponsiveDialog } from '@seed-design/react';
import { X } from 'lucide-react';
import type { ReactNode } from 'react';

export function DialogHeader({ title, onClose, disabled = false }: { title: ReactNode; onClose: () => void; disabled?: boolean }) {
  return (
    <ResponsiveDialog.Header>
      <div className="flex items-center justify-between gap-2">
        <ResponsiveDialog.Title>{title}</ResponsiveDialog.Title>
        <ActionButton type="button" variant="ghost" size="small" layout="iconOnly" className="min-h-11 min-w-11 shrink-0"
          aria-label="닫기" disabled={disabled} onClick={onClose}>
          <Icon svg={<X />} />
        </ActionButton>
      </div>
    </ResponsiveDialog.Header>
  );
}
