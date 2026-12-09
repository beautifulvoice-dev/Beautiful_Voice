import { useEffect, useId, useRef } from 'react';
import { useBlocker, useLocation, useNavigate } from 'react-router';

export function useEditorNavigation({ open, dirty, busy, phone, onBack }: {
  open: boolean; dirty: boolean; busy: boolean; phone: boolean; onBack: () => void;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const editor = useId();
  const originKey = useRef<string | null>(null);
  const finishBack = useRef<(() => void) | null>(null);
  const historyEntry = originKey.current !== null && location.key !== originKey.current
    && location.state?.bvEditor === editor;
  const blocker = useBlocker(({ currentLocation, nextLocation, historyAction }) => {
    // 로그인이 끝나 lib/http가 로그인 화면으로 보내는 이동은 막지 않는다 — 저장 중·입력 중이어도(M2-R10, #236 리뷰).
    // 세션이 없어 어차피 저장되지 않는 입력이다.
    if (nextLocation.pathname === '/login') return false;
    if (!open || (!dirty && !busy)) return false;
    if (historyAction === 'POP' && nextLocation.key === originKey.current) return finishBack.current === null;
    return currentLocation.pathname !== nextLocation.pathname;
  });
  const closingWithBack = blocker.state === 'blocked' && blocker.location.key === originKey.current;

  // 같은 주소에 입력창 기록을 하나 둬 직접 연 모바일 화면에서도 뒤로가기가 먼저 창을 닫게 한다.
  useEffect(() => {
    if (!open) {
      originKey.current = null;
      return;
    }
    if (originKey.current !== null || !phone) return;
    originKey.current = location.key;
    void navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, {
      state: { ...location.state, bvEditor: editor }, preventScrollReset: true,
    });
  }, [editor, location, navigate, open, phone]);

  const hadHistoryEntry = useRef(false);
  useEffect(() => {
    if (!open) {
      hadHistoryEntry.current = false;
      return;
    }
    if (historyEntry) hadHistoryEntry.current = true;
    if (hadHistoryEntry.current && location.key === originKey.current) {
      hadHistoryEntry.current = false;
      const action = finishBack.current ?? onBack;
      finishBack.current = null;
      action();
    }
  }, [historyEntry, location.key, onBack, open]);

  useEffect(() => {
    if (busy && blocker.state === 'blocked') blocker.reset();
  }, [blocker, busy]);

  useEffect(() => {
    if (!open || (!dirty && !busy)) return;
    const protect = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', protect);
    return () => window.removeEventListener('beforeunload', protect);
  }, [open, dirty, busy]);

  function finish(action: () => void) {
    if (historyEntry && originKey.current !== null) {
      if (finishBack.current) return;
      finishBack.current = action;
      void navigate(-1);
    } else action();
  }

  return { blocker, closingWithBack, finish };
}
