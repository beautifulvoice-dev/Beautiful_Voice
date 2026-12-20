import { ActionButton } from '@seed-design/react';
import { useState } from 'react';
import type { DismissReason } from '@/features/cards/api';

const REASONS = [
  { value: 'already_handled', label: '이미 처리함' },
  { value: 'wrong_content', label: '내용이 틀림' },
  { value: 'not_booking', label: '예약이 아님' },
] as const;

export function DismissCardButton({ onDismiss }: { onDismiss: (reason?: DismissReason) => void }) {
  const [reason, setReason] = useState<DismissReason>();
  return (
    <div className="space-y-1">
      <details className="text-sm text-ink-soft">
        <summary className="min-h-11 cursor-pointer content-center">치우기 이유 (선택)</summary>
        <label className="grid gap-1">
          치우는 이유
          <select className="min-h-11 rounded-lg border border-line bg-paper px-3"
            value={reason ?? ''} onChange={(event) => setReason(REASONS.find(({ value }) => value === event.target.value)?.value)}>
            <option value="">선택 안 함</option>
            {REASONS.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
      </details>
      <ActionButton type="button" variant="ghost" size="medium" className="w-full" onClick={() => onDismiss(reason)}>치우기</ActionButton>
    </div>
  );
}
